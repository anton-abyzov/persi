// @effect-diagnostics nodeBuiltinImport:off -- Guard test walks apps/server/src and parses files with TypeScript AST.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "@effect/vitest";
import ts from "typescript-legacy";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../../..",
);
const SERVER_SRC_DIR = NodePath.join(REPO_ROOT, "apps/server/src");

/**
 * Exact files under `apps/server/src` allowed to read a CLI login file
 * (`auth.json` or `.credentials.json`). No patterns or globs.
 *
 * Scoped by increment 1401: other-provider opt-in usage readers and managed Codex.
 */
const LOGIN_FILE_READ_ALLOWLIST = new Set<string>([
  "apps/server/src/provider/cursorKeychainToken.ts",
  "apps/server/src/provider/grokUsageLimits.ts",
  "apps/server/src/provider/CodexChatGptAuth.ts",
  "apps/server/src/provider/cursorUsageLimits.ts",
  "apps/server/src/provider/openCodeUsageLimits.ts",
]);

/**
 * Exact files under `apps/server/src` allowed to call an OS credential store
 * (`security` Keychain CLI, `secret-tool`, `cmdkey`, `@napi-rs/keyring`, `keytar`).
 * No patterns or globs.
 *
 * Includes Cursor's opt-in keychain reader (in 1401's spec allowlist) plus three
 * non-provider Persi-owned macOS Keychain stores added after November 18, 2026
 * (kept separate from `LOGIN_FILE_READ_ALLOWLIST` so they still cannot read
 * CLI login files).
 */
const CREDENTIAL_STORE_ALLOWLIST = new Set<string>([
  "apps/server/src/provider/cursorKeychainToken.ts",
  // Increment 0898: Persi-owned vskill API token in macOS Keychain.
  "apps/server/src/project/vskillApiToken.ts",
  // Increment 1648: Persi-owned cloud-environment provider token in macOS Keychain.
  "apps/server/src/cloudEnvironments/keychainToken.ts",
  // Increment 1769: Persi-owned Google/Slack integration secrets in macOS Keychain.
  "apps/server/src/integrations/keychainSecrets.ts",
]);

const SKIP_DIRS = new Set(["fixtures", "testkit", "testing", "__tests__"]);
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);

const LOGIN_FILE_BASENAME_PATTERN = /(?:^|[\\/])(?:auth\.json|\.credentials\.json)$/u;

const READ_CALL_NAMES = new Set([
  "readFile",
  "readFileString",
  "readFileSync",
  "createReadStream",
  "open",
  "readText",
  "loginFileMark",
  "readLoginIdentity",
  "watchLoginChanges",
]);

const PATH_JOIN_NAMES = new Set(["join", "resolve"]);

const KEYRING_PACKAGES = new Set(["@napi-rs/keyring", "keytar"]);

const CREDENTIAL_BINARIES = new Set([
  "security",
  "/usr/bin/security",
  "secret-tool",
  "/usr/bin/secret-tool",
  "cmdkey",
  "cmdkey.exe",
]);

const MAYBE_RELEVANT_SOURCE =
  /auth\.json|\.credentials\.json|security|secret-tool|cmdkey|keyring|keytar|generic-password|internet-password|find-certificate|dump-keychain/u;

const KEYCHAIN_SUBCOMMANDS = [
  "find-generic-password",
  "find-internet-password",
  "add-generic-password",
  "delete-generic-password",
  "find-certificate",
  "dump-keychain",
];

interface GuardViolation {
  readonly file: string;
  readonly line: number;
  readonly kind: "login-file-read" | "credential-store";
  readonly detail: string;
}

function walkServerSourceFiles(dir: string): Array<string> {
  const results: Array<string> = [];
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      results.push(...walkServerSourceFiles(fullPath));
      continue;
    }
    if (!entry.isFile()) continue;
    if (entry.name.endsWith(".d.ts")) continue;
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(entry.name)) continue;
    if (!SOURCE_EXTENSIONS.has(NodePath.extname(entry.name))) continue;
    results.push(fullPath);
  }
  return results.sort();
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (true) {
    if (ts.isParenthesizedExpression(current)) {
      current = current.expression;
    } else if (ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
      current = current.expression;
    } else if (ts.isNonNullExpression(current)) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

function calleeName(expression: ts.Expression): string | undefined {
  const unwrapped = unwrapExpression(expression);
  if (ts.isIdentifier(unwrapped)) return unwrapped.text;
  if (ts.isPropertyAccessExpression(unwrapped)) return unwrapped.name.text;
  return undefined;
}

function literalText(node: ts.Expression): string | undefined {
  const unwrapped = unwrapExpression(node);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  return undefined;
}

function templateTailText(node: ts.Expression): string | undefined {
  const unwrapped = unwrapExpression(node);
  if (ts.isTemplateExpression(unwrapped)) {
    const lastSpan = unwrapped.templateSpans[unwrapped.templateSpans.length - 1];
    return lastSpan?.literal.text;
  }
  return literalText(unwrapped);
}

function isLoginFilePathExpression(
  node: ts.Expression,
  loginPathBindings: ReadonlySet<string>,
): boolean {
  const unwrapped = unwrapExpression(node);

  if (ts.isIdentifier(unwrapped)) {
    return loginPathBindings.has(unwrapped.text);
  }

  const tail = templateTailText(unwrapped);
  if (tail !== undefined && LOGIN_FILE_BASENAME_PATTERN.test(tail)) {
    return true;
  }

  if (ts.isConditionalExpression(unwrapped)) {
    return (
      isLoginFilePathExpression(unwrapped.whenTrue, loginPathBindings) ||
      isLoginFilePathExpression(unwrapped.whenFalse, loginPathBindings)
    );
  }

  if (
    ts.isBinaryExpression(unwrapped) &&
    unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    return isLoginFilePathExpression(unwrapped.right, loginPathBindings);
  }

  if (ts.isCallExpression(unwrapped)) {
    const name = calleeName(unwrapped.expression);
    if (name !== undefined && PATH_JOIN_NAMES.has(name) && unwrapped.arguments.length > 0) {
      const lastArg = unwrapped.arguments[unwrapped.arguments.length - 1]!;
      return isLoginFilePathExpression(lastArg, loginPathBindings);
    }
  }

  return false;
}

function resolveStringExpression(
  node: ts.Expression,
  stringBindings: ReadonlyMap<string, string>,
): string | undefined {
  const direct = literalText(node);
  if (direct !== undefined) return direct;
  const unwrapped = unwrapExpression(node);
  if (ts.isIdentifier(unwrapped)) return stringBindings.get(unwrapped.text);
  return undefined;
}

function containsKeychainSubcommand(text: string): boolean {
  return KEYCHAIN_SUBCOMMANDS.some((subcommand) => text.includes(subcommand));
}

function expressionContainsKeychainSubcommand(
  node: ts.Expression,
  stringBindings: ReadonlyMap<string, string>,
): boolean {
  const resolved = resolveStringExpression(node, stringBindings);
  if (resolved !== undefined) return containsKeychainSubcommand(resolved);
  const unwrapped = unwrapExpression(node);
  if (ts.isTemplateExpression(unwrapped)) {
    if (containsKeychainSubcommand(unwrapped.head.text)) return true;
    return unwrapped.templateSpans.some(
      (span) =>
        containsKeychainSubcommand(span.literal.text) ||
        expressionContainsKeychainSubcommand(span.expression, stringBindings),
    );
  }
  if (ts.isArrayLiteralExpression(unwrapped)) {
    return unwrapped.elements.some(
      (element) =>
        !ts.isOmittedExpression(element) &&
        !ts.isSpreadElement(element) &&
        expressionContainsKeychainSubcommand(element, stringBindings),
    );
  }
  return false;
}

function isSecurityInvocation(
  call: ts.CallExpression,
  stringBindings: ReadonlyMap<string, string>,
): string | undefined {
  for (let index = 0; index < call.arguments.length; index += 1) {
    const arg = call.arguments[index]!;
    const resolved = resolveStringExpression(arg, stringBindings);
    if (resolved !== undefined) {
      if (KEYRING_PACKAGES.has(resolved)) {
        return `loads credential store package "${resolved}"`;
      }
      if (
        resolved === "secret-tool" ||
        resolved === "/usr/bin/secret-tool" ||
        resolved === "cmdkey" ||
        resolved === "cmdkey.exe"
      ) {
        return `invokes OS credential store command "${resolved}"`;
      }
      if (resolved === "security" || resolved === "/usr/bin/security") {
        // Require either a keychain subcommand / `-i` flag in sibling args, or a runner call.
        const name = calleeName(call.expression) ?? "";
        const looksLikeExec =
          /^(?:exec|execFile|execFileSync|execSync|spawn|spawnSync|make|run|runCommand|command)$/u.test(
            name,
          );
        const siblingArgs = call.arguments.slice(index + 1);
        const hasKeychainArg = siblingArgs.some((sibling) => {
          if (expressionContainsKeychainSubcommand(sibling, stringBindings)) return true;
          const unwrapped = unwrapExpression(sibling);
          if (ts.isArrayLiteralExpression(unwrapped)) {
            return unwrapped.elements.some((el) => {
              if (ts.isOmittedExpression(el) || ts.isSpreadElement(el)) return false;
              const value = resolveStringExpression(el, stringBindings);
              return value === "-i" || (value !== undefined && containsKeychainSubcommand(value));
            });
          }
          return false;
        });
        if (looksLikeExec || hasKeychainArg) {
          return `invokes macOS Keychain CLI "${resolved}"`;
        }
      }
    }

    if (expressionContainsKeychainSubcommand(arg, stringBindings)) {
      return "invokes macOS Keychain subcommand";
    }

    const unwrapped = unwrapExpression(arg);
    if (ts.isObjectLiteralExpression(unwrapped)) {
      for (const prop of unwrapped.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const propName = ts.isIdentifier(prop.name)
          ? prop.name.text
          : ts.isStringLiteral(prop.name)
            ? prop.name.text
            : undefined;
        if (propName === "command" || propName === "file" || propName === "executable") {
          const cmd = resolveStringExpression(prop.initializer, stringBindings);
          if (cmd !== undefined && CREDENTIAL_BINARIES.has(cmd)) {
            return `configures OS credential store command "${cmd}"`;
          }
        }
        if (
          propName === "args" &&
          expressionContainsKeychainSubcommand(prop.initializer, stringBindings)
        ) {
          return "configures macOS Keychain subcommand args";
        }
      }
    }
  }
  return undefined;
}

function scanSourceText(
  relPath: string,
  sourceText: string,
  options?: {
    readonly allowLoginFileRead?: boolean;
    readonly allowCredentialStore?: boolean;
  },
): Array<GuardViolation> {
  const allowLoginFileRead = options?.allowLoginFileRead ?? LOGIN_FILE_READ_ALLOWLIST.has(relPath);
  const allowCredentialStore =
    options?.allowCredentialStore ?? CREDENTIAL_STORE_ALLOWLIST.has(relPath);
  const sourceFile = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true);
  const violations: Array<GuardViolation> = [];

  const loginPathBindings = new Set<string>();
  const stringBindings = new Map<string, string>();

  const lineOf = (node: ts.Node) =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!allowCredentialStore && KEYRING_PACKAGES.has(node.moduleSpecifier.text)) {
        violations.push({
          file: relPath,
          line: lineOf(node),
          kind: "credential-store",
          detail: `imports credential store package "${node.moduleSpecifier.text}"`,
        });
      }
    }

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const boundString = resolveStringExpression(node.initializer, stringBindings);
      if (boundString !== undefined) {
        stringBindings.set(node.name.text, boundString);
      }
      if (isLoginFilePathExpression(node.initializer, loginPathBindings)) {
        loginPathBindings.add(node.name.text);
      }
    }

    if (ts.isCallExpression(node)) {
      // Dynamic import("@napi-rs/keyring") / import("keytar")
      if (
        !allowCredentialStore &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length > 0
      ) {
        const spec = resolveStringExpression(node.arguments[0]!, stringBindings);
        if (spec !== undefined && KEYRING_PACKAGES.has(spec)) {
          violations.push({
            file: relPath,
            line: lineOf(node),
            kind: "credential-store",
            detail: `dynamically imports credential store package "${spec}"`,
          });
        }
      }

      if (!allowLoginFileRead) {
        const name = calleeName(node.expression);
        if (name !== undefined && READ_CALL_NAMES.has(name)) {
          const directRead = node.arguments.some((arg) =>
            isLoginFilePathExpression(arg, loginPathBindings),
          );
          const objectPathRead = node.arguments.some((arg) => {
            const unwrapped = unwrapExpression(arg);
            if (!ts.isObjectLiteralExpression(unwrapped)) return false;
            return unwrapped.properties.some((prop) => {
              if (!ts.isPropertyAssignment(prop)) return false;
              const propName = ts.isIdentifier(prop.name)
                ? prop.name.text
                : ts.isStringLiteral(prop.name)
                  ? prop.name.text
                  : undefined;
              return (
                (propName === "filePath" || propName === "path") &&
                isLoginFilePathExpression(prop.initializer, loginPathBindings)
              );
            });
          });
          if (directRead || objectPathRead) {
            violations.push({
              file: relPath,
              line: lineOf(node),
              kind: "login-file-read",
              detail: `passes auth.json/.credentials.json path to ${name}()`,
            });
          }
        }
      }

      if (!allowCredentialStore) {
        const credentialDetail = isSecurityInvocation(node, stringBindings);
        if (credentialDetail !== undefined) {
          violations.push({
            file: relPath,
            line: lineOf(node),
            kind: "credential-store",
            detail: credentialDetail,
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return violations;
}

describe("CLI login file read & credential store guard (1401)", () => {
  it("lists only exact existing file paths with no glob patterns", () => {
    for (const file of [...LOGIN_FILE_READ_ALLOWLIST, ...CREDENTIAL_STORE_ALLOWLIST]) {
      expect(file).not.toMatch(/[*?[\]{}]/u);
      expect(NodeFS.existsSync(NodePath.join(REPO_ROOT, file))).toBe(true);
    }
  });

  it("blocks auth.json / .credentials.json reads and OS credential store calls outside the allowlists", () => {
    const files = walkServerSourceFiles(SERVER_SRC_DIR);
    expect(files.length).toBeGreaterThan(100);

    const violations: Array<GuardViolation> = [];
    for (const fullPath of files) {
      const content = NodeFS.readFileSync(fullPath, "utf8");
      if (!MAYBE_RELEVANT_SOURCE.test(content)) continue;
      const relPath = NodePath.relative(REPO_ROOT, fullPath).split(NodePath.sep).join("/");
      violations.push(...scanSourceText(relPath, content));
    }

    expect(violations).toEqual([]);
  });

  it("catches direct, indirect, and helper login-file reads plus credential-store calls", () => {
    const offendingSamples: ReadonlyArray<{
      readonly label: string;
      readonly code: string;
      readonly kind: GuardViolation["kind"];
    }> = [
      {
        label: "direct readFileString on auth.json",
        code: `fs.readFileString(path.join(home, "auth.json"));`,
        kind: "login-file-read",
      },
      {
        label: "direct readFile on .credentials.json",
        code: `NodeFSP.readFile(join(home, ".claude/.credentials.json"), "utf8");`,
        kind: "login-file-read",
      },
      {
        label: "indirect variable passed to host.readText",
        code: `const authPath = path.join(codexHome, "auth.json"); host.readText(authPath);`,
        kind: "login-file-read",
      },
      {
        label: "createReadStream on template path",
        code: "NodeFS.createReadStream(`${home}/.claude/.credentials.json`);",
        kind: "login-file-read",
      },
      {
        label: "open and readFileSync on auth.json",
        code: `NodeFS.readFileSync("/tmp/auth.json"); fs.open(path.join(dir, "auth.json"));`,
        kind: "login-file-read",
      },
      {
        label: "content-reading login helpers on auth.json",
        code: `
          const p = path.join(dir, "auth.json");
          loginFileMark(p);
          readLoginIdentity(p, parse);
          watchLoginChanges({ filePath: p, readIdentity: parse, onChange });
        `,
        kind: "login-file-read",
      },
      {
        label: "macOS security find-generic-password",
        code: `host.exec("security", ["find-generic-password", "-s", "Claude Code-credentials"]);`,
        kind: "credential-store",
      },
      {
        label: "const /usr/bin/security spawned interactively",
        code: `const SEC = "/usr/bin/security"; spawn(SEC, ["-i"]);`,
        kind: "credential-store",
      },
      {
        label: "secret-tool and cmdkey calls",
        code: `execFile("secret-tool", ["lookup", "service", "codex"]); execFile("cmdkey", ["/list"]);`,
        kind: "credential-store",
      },
      {
        label: "keyring and keytar imports",
        code: `import { AsyncEntry } from "@napi-rs/keyring"; const k = require("keytar");`,
        kind: "credential-store",
      },
    ];

    for (const sample of offendingSamples) {
      const found = scanSourceText("apps/server/src/example.ts", sample.code, {
        allowLoginFileRead: false,
        allowCredentialStore: false,
      });
      expect(found.length, sample.label).toBeGreaterThan(0);
      expect(
        found.every((v) => v.kind === sample.kind),
        sample.label,
      ).toBe(true);
    }
  });

  it("allows stat, fileSize, watchMarkChanges, path naming, regexes, and comments", () => {
    const allowedCode = `
      // Never read ~/.codex/auth.json or call security find-generic-password
      const SENSITIVE = ["auth.json", ".credentials.json"];
      const authFilePath = pathService.join(accountKey, "auth.json");
      const credsPath = join(host.home, ".claude/.credentials.json");
      const info = await fs.stat(authFilePath);
      const size = await host.fileSize(credsPath);
      loginFileStatMark(authFilePath);
      watchMarkChanges({
        watches: [{ directory: accountKey, fileName: "auth.json" }],
        readMark: loginFileStatMark(authFilePath),
        onChange,
      });
      const detector = /\\bsecurity\\s+find-generic-password\\b/u;
      const category = ["security", "reliability"];
    `;

    expect(
      scanSourceText("apps/server/src/example.ts", allowedCode, {
        allowLoginFileRead: false,
        allowCredentialStore: false,
      }),
    ).toEqual([]);
  });
});
