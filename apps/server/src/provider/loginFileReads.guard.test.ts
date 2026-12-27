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
 * Scoped by increment 1401 (D-01): other-provider opt-in usage readers,
 * managed Codex, and the pre-existing Muse Code sign-in watcher / Cursor
 * usage caller explicitly left out of 1401.
 */
const LOGIN_FILE_READ_ALLOWLIST = new Set<string>([
  "apps/server/src/provider/cursorKeychainToken.ts",
  "apps/server/src/provider/grokUsageLimits.ts",
  "apps/server/src/provider/CodexChatGptAuth.ts",
  "apps/server/src/provider/cursorUsageLimits.ts",
  "apps/server/src/provider/openCodeUsageLimits.ts",
  // Pre-existing opt-in Cursor account usage caller (passes Cursor auth.json to cursorUsageReader.ts, off by default per 1415 / D-01).
  "apps/server/src/usage/UsageService.ts",
  // Pre-existing Muse Code sign-in watcher & email reader (explicitly out of scope per 1401 D-01).
  "apps/server/src/provider/Drivers/MuseDriver.ts",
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
  "openSync",
  "readText",
  "stream",
  "loginFileMark",
  "readLoginIdentity",
  "watchLoginChanges",
]);

const READ_CALL_TEXT_HINT =
  /\b(?:readFile|readFileString|readFileSync|createReadStream|open|openSync|readText|stream|loginFileMark|readLoginIdentity|watchLoginChanges)\b/u;

const PATH_JOIN_NAMES = new Set(["join", "resolve"]);
const EFFECT_PASSTHROUGH_NAMES = new Set([
  "gen",
  "map",
  "flatMap",
  "sync",
  "suspend",
  "succeed",
  "try",
  "tryPromise",
]);

const KEYRING_PACKAGES = new Set(["@napi-rs/keyring", "keytar"]);

const CREDENTIAL_BINARY_BASENAME_PATTERN = /(?:^|[\\/])(?:secret-tool|cmdkey(?:\.exe)?)$/iu;
const CREDENTIAL_SHELL_PATTERN =
  /(?:^|[\s"'`;&|(\\/])(?:secret-tool|cmdkey(?:\.exe)?)(?:\s|$|["'`;|&)])/iu;
const SECURITY_BINARY_PATTERN = /(?:^|[\\/])security$/iu;

const LOGIN_FILE_TEXT_HINT = /auth\.json|\.credentials\.json/u;
const CREDENTIAL_STORE_TEXT_HINT =
  /security|secret-tool|cmdkey|keyring|keytar|generic-password|internet-password|find-certificate|dump-keychain/iu;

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

interface ReaderFunctionSignature {
  readonly directParamIndices: Set<number>;
  readonly objectParamProps: Map<number, Set<string>>;
}

interface CrossFileIndex {
  /** relPath -> exported function names that return a login-file path */
  readonly exportedPathProducers: Map<string, Set<string>>;
  /** relPath -> exported function name -> reader parameter signature */
  readonly exportedReaders: Map<string, Map<string, ReaderFunctionSignature>>;
}

interface FileBindings {
  readonly loginPathBindings: Set<string>;
  readonly loginObjectProps: Map<string, Set<string>>;
  readonly loginArrayBindings: Set<string>;
  readonly loginPathFunctions: Set<string>;
  readonly stringBindings: Map<string, string>;
  readonly objectStringBindings: Map<string, Map<string, string>>;
  readonly readCallNames: Set<string>;
  readonly readerFunctions: Map<string, ReaderFunctionSignature>;
}

function normalizeRelPath(fullPath: string): string {
  return NodePath.relative(REPO_ROOT, fullPath).split(NodePath.sep).join("/");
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

function resolveRelativeImport(
  fromRelPath: string,
  specifier: string,
  knownRelPaths: ReadonlySet<string>,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const fromDir = NodePath.posix.dirname(fromRelPath);
  const base = NodePath.posix.normalize(NodePath.posix.join(fromDir, specifier));
  const candidates = [base];
  const ext = NodePath.posix.extname(base);
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    const stem = base.slice(0, -ext.length);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  } else if (ext === "") {
    candidates.push(
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}/index.ts`,
      `${base}/index.tsx`,
    );
  }
  for (const candidate of candidates) {
    if (knownRelPaths.has(candidate)) return candidate;
  }
  return undefined;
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
    } else if (ts.isAwaitExpression(current)) {
      current = current.expression;
    } else if (ts.isYieldExpression(current) && current.expression) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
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

function memberAccessKeys(
  node: ts.Expression,
): { readonly object: string; readonly property: string } | undefined {
  const unwrapped = unwrapExpression(node);
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const obj = unwrapExpression(unwrapped.expression);
    if (ts.isIdentifier(obj)) {
      return { object: obj.text, property: unwrapped.name.text };
    }
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    const obj = unwrapExpression(unwrapped.expression);
    const key = literalText(unwrapped.argumentExpression);
    if (ts.isIdentifier(obj) && key !== undefined) {
      return { object: obj.text, property: key };
    }
  }
  return undefined;
}

function resolveStringExpression(
  node: ts.Expression,
  bindings: Pick<FileBindings, "stringBindings" | "objectStringBindings">,
): string | undefined {
  const direct = literalText(node);
  if (direct !== undefined) return direct;
  const unwrapped = unwrapExpression(node);
  if (ts.isIdentifier(unwrapped)) return bindings.stringBindings.get(unwrapped.text);
  const member = memberAccessKeys(unwrapped);
  if (member !== undefined) {
    return bindings.objectStringBindings.get(member.object)?.get(member.property);
  }
  return undefined;
}

function isLoginFilePathExpression(node: ts.Expression, bindings: FileBindings): boolean {
  const unwrapped = unwrapExpression(node);

  if (ts.isIdentifier(unwrapped)) {
    return bindings.loginPathBindings.has(unwrapped.text);
  }

  const member = memberAccessKeys(unwrapped);
  if (member !== undefined && bindings.loginObjectProps.get(member.object)?.has(member.property)) {
    return true;
  }

  const directString = resolveStringExpression(unwrapped, bindings);
  if (directString !== undefined && LOGIN_FILE_BASENAME_PATTERN.test(directString)) {
    return true;
  }

  if (ts.isTemplateExpression(unwrapped)) {
    const lastSpan = unwrapped.templateSpans[unwrapped.templateSpans.length - 1];
    if (lastSpan !== undefined) {
      const tail = lastSpan.literal.text;
      if (LOGIN_FILE_BASENAME_PATTERN.test(tail)) return true;
      if (tail === "" && isLoginFilePathExpression(lastSpan.expression, bindings)) return true;
    }
  }

  if (ts.isConditionalExpression(unwrapped)) {
    return (
      isLoginFilePathExpression(unwrapped.whenTrue, bindings) ||
      isLoginFilePathExpression(unwrapped.whenFalse, bindings)
    );
  }

  if (ts.isBinaryExpression(unwrapped)) {
    const op = unwrapped.operatorToken.kind;
    if (op === ts.SyntaxKind.PlusToken) {
      return isLoginFilePathExpression(unwrapped.right, bindings);
    }
    if (
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      return (
        isLoginFilePathExpression(unwrapped.left, bindings) ||
        isLoginFilePathExpression(unwrapped.right, bindings)
      );
    }
  }

  if (ts.isCallExpression(unwrapped)) {
    const name = calleeName(unwrapped.expression);
    if (name !== undefined && PATH_JOIN_NAMES.has(name) && unwrapped.arguments.length > 0) {
      const lastArg = unwrapped.arguments[unwrapped.arguments.length - 1]!;
      return isLoginFilePathExpression(lastArg, bindings);
    }
    if (name !== undefined && bindings.loginPathFunctions.has(name)) {
      return true;
    }
    if (name === "pipe" && ts.isPropertyAccessExpression(unwrapped.expression)) {
      if (isLoginFilePathExpression(unwrapped.expression.expression, bindings)) {
        return true;
      }
    }
    if (isEffectProducingLoginPath(unwrapped, bindings)) {
      return true;
    }
  }

  return false;
}

function isEffectProducingLoginPath(call: ts.CallExpression, bindings: FileBindings): boolean {
  const name = calleeName(call.expression);
  if (name === undefined || !EFFECT_PASSTHROUGH_NAMES.has(name)) return false;
  for (const arg of call.arguments) {
    const unwrapped = unwrapExpression(arg);
    if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
      if (functionReturnsLoginPath(unwrapped, bindings)) return true;
    } else if (name === "succeed" && isLoginFilePathExpression(unwrapped, bindings)) {
      return true;
    }
  }
  return false;
}

function functionReturnsLoginPath(
  fn: ts.FunctionLikeDeclarationBase,
  bindings: FileBindings,
): boolean {
  if (!fn.body) return false;
  if (!ts.isBlock(fn.body)) {
    return isLoginFilePathExpression(fn.body, bindings);
  }
  let returnsLogin = false;
  const walk = (node: ts.Node) => {
    if (returnsLogin) return;
    if (ts.isReturnStatement(node) && node.expression) {
      if (isLoginFilePathExpression(node.expression, bindings)) {
        returnsLogin = true;
        return;
      }
    }
    if (
      node !== fn &&
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node))
    ) {
      return;
    }
    ts.forEachChild(node, walk);
  };
  walk(fn.body);
  return returnsLogin;
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const modifiers = ts.getModifiers(node);
  return modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

function addObjectProp(map: Map<string, Set<string>>, obj: string, prop: string): boolean {
  let props = map.get(obj);
  if (!props) {
    props = new Set<string>();
    map.set(obj, props);
  }
  if (props.has(prop)) return false;
  props.add(prop);
  return true;
}

function addReaderSignature(
  map: Map<string, ReaderFunctionSignature>,
  fnName: string,
  sig: ReaderFunctionSignature,
): boolean {
  if (sig.directParamIndices.size === 0 && sig.objectParamProps.size === 0) return false;
  let existing = map.get(fnName);
  if (!existing) {
    existing = { directParamIndices: new Set(), objectParamProps: new Map() };
    map.set(fnName, existing);
  }
  let changed = false;
  for (const idx of sig.directParamIndices) {
    if (!existing.directParamIndices.has(idx)) {
      existing.directParamIndices.add(idx);
      changed = true;
    }
  }
  for (const [idx, props] of sig.objectParamProps) {
    let target = existing.objectParamProps.get(idx);
    if (!target) {
      target = new Set();
      existing.objectParamProps.set(idx, target);
    }
    for (const prop of props) {
      if (!target.has(prop)) {
        target.add(prop);
        changed = true;
      }
    }
  }
  return changed;
}

function isCallReadingExpression(
  call: ts.CallExpression,
  matchExpr: (expr: ts.Expression) => boolean,
  readCallNames: ReadonlySet<string>,
  readerFunctions: ReadonlyMap<string, ReaderFunctionSignature>,
): string | undefined {
  const name = calleeName(call.expression);
  if (name === undefined) return undefined;

  if (readCallNames.has(name)) {
    const directRead = call.arguments.some((arg) => matchExpr(arg));
    const objectPathRead = call.arguments.some((arg) => {
      const unwrapped = unwrapExpression(arg);
      if (!ts.isObjectLiteralExpression(unwrapped)) return false;
      return unwrapped.properties.some((prop) => {
        if (ts.isPropertyAssignment(prop)) {
          const propName = propertyNameText(prop.name);
          return (propName === "filePath" || propName === "path") && matchExpr(prop.initializer);
        }
        if (ts.isShorthandPropertyAssignment(prop)) {
          const propName = prop.name.text;
          return (propName === "filePath" || propName === "path") && matchExpr(prop.name);
        }
        return false;
      });
    });
    if (directRead || objectPathRead) return name;
  }

  const sig = readerFunctions.get(name);
  if (sig !== undefined) {
    for (const paramIdx of sig.directParamIndices) {
      const arg = call.arguments[paramIdx];
      if (arg !== undefined && matchExpr(arg)) return name;
    }
    for (const [paramIdx, propNames] of sig.objectParamProps) {
      const arg = call.arguments[paramIdx];
      if (arg === undefined) continue;
      const unwrapped = unwrapExpression(arg);
      if (!ts.isObjectLiteralExpression(unwrapped)) continue;
      for (const prop of unwrapped.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const propName = propertyNameText(prop.name);
          if (propName !== undefined && propNames.has(propName) && matchExpr(prop.initializer)) {
            return name;
          }
        } else if (ts.isShorthandPropertyAssignment(prop)) {
          const propName = prop.name.text;
          if (propNames.has(propName) && matchExpr(prop.name)) {
            return name;
          }
        }
      }
    }
  }

  return undefined;
}

function expressionUsesIdentifier(
  expr: ts.Expression,
  taintedVars: ReadonlySet<string>,
  taintedObjectProps: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  const unwrapped = unwrapExpression(expr);
  if (ts.isIdentifier(unwrapped)) {
    return taintedVars.has(unwrapped.text);
  }
  const member = memberAccessKeys(unwrapped);
  if (member !== undefined && taintedObjectProps.get(member.object)?.has(member.property)) {
    return true;
  }
  if (ts.isConditionalExpression(unwrapped)) {
    return (
      expressionUsesIdentifier(unwrapped.whenTrue, taintedVars, taintedObjectProps) ||
      expressionUsesIdentifier(unwrapped.whenFalse, taintedVars, taintedObjectProps)
    );
  }
  if (ts.isBinaryExpression(unwrapped)) {
    const op = unwrapped.operatorToken.kind;
    if (
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      return (
        expressionUsesIdentifier(unwrapped.left, taintedVars, taintedObjectProps) ||
        expressionUsesIdentifier(unwrapped.right, taintedVars, taintedObjectProps)
      );
    }
  }
  return false;
}

function inferReaderSignature(
  fn: ts.FunctionLikeDeclarationBase,
  readCallNames: ReadonlySet<string>,
  readerFunctions: ReadonlyMap<string, ReaderFunctionSignature>,
): ReaderFunctionSignature {
  const directParamIndices = new Set<number>();
  const objectParamProps = new Map<number, Set<string>>();
  if (!fn.body || fn.parameters.length === 0) return { directParamIndices, objectParamProps };

  const readerCalls: Array<ts.CallExpression> = [];
  const collectCalls = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name !== undefined && (readCallNames.has(name) || readerFunctions.has(name))) {
        readerCalls.push(node);
      }
    }
    ts.forEachChild(node, collectCalls);
  };
  collectCalls(fn.body);
  if (readerCalls.length === 0) return { directParamIndices, objectParamProps };

  for (let index = 0; index < fn.parameters.length; index += 1) {
    const param = fn.parameters[index]!;
    if (ts.isIdentifier(param.name)) {
      const paramName = param.name.text;
      const taintedVars = new Set<string>([paramName]);
      const emptyProps = new Map<string, Set<string>>();
      const propToVar = new Map<string, string>();
      const collectAliases = (node: ts.Node) => {
        if (ts.isVariableDeclaration(node) && node.initializer) {
          if (
            ts.isIdentifier(node.name) &&
            expressionUsesIdentifier(node.initializer, taintedVars, emptyProps)
          ) {
            taintedVars.add(node.name.text);
          } else if (ts.isObjectBindingPattern(node.name)) {
            const init = unwrapExpression(node.initializer);
            if (ts.isIdentifier(init) && init.text === paramName) {
              for (const el of node.name.elements) {
                if (!ts.isIdentifier(el.name)) continue;
                const prop = el.propertyName ? propertyNameText(el.propertyName) : el.name.text;
                if (prop !== undefined) propToVar.set(el.name.text, prop);
              }
            }
          }
        }
        ts.forEachChild(node, collectAliases);
      };
      collectAliases(fn.body);

      let readsDirect = false;
      const readProps = new Set<string>();
      for (const call of readerCalls) {
        if (
          !readsDirect &&
          isCallReadingExpression(
            call,
            (expr) => expressionUsesIdentifier(expr, taintedVars, emptyProps),
            readCallNames,
            readerFunctions,
          ) !== undefined
        ) {
          readsDirect = true;
        }
        for (const candidateProp of ["filePath", "path"]) {
          const propMap = new Map<string, Set<string>>([[paramName, new Set([candidateProp])]]);
          const varSet = new Set<string>();
          for (const [v, p] of propToVar) {
            if (p === candidateProp) varSet.add(v);
          }
          if (
            isCallReadingExpression(
              call,
              (expr) => expressionUsesIdentifier(expr, varSet, propMap),
              readCallNames,
              readerFunctions,
            ) !== undefined
          ) {
            readProps.add(candidateProp);
          }
        }
      }
      if (readsDirect) directParamIndices.add(index);
      if (readProps.size > 0) objectParamProps.set(index, readProps);
    } else if (ts.isObjectBindingPattern(param.name)) {
      const readProps = new Set<string>();
      for (const el of param.name.elements) {
        if (!ts.isIdentifier(el.name)) continue;
        const propName = el.propertyName ? propertyNameText(el.propertyName) : el.name.text;
        if (propName === undefined) continue;
        const tainted = new Set<string>([el.name.text]);
        const emptyProps = new Map<string, Set<string>>();
        if (
          readerCalls.some(
            (call) =>
              isCallReadingExpression(
                call,
                (expr) => expressionUsesIdentifier(expr, tainted, emptyProps),
                readCallNames,
                readerFunctions,
              ) !== undefined,
          )
        ) {
          readProps.add(propName);
        }
      }
      if (readProps.size > 0) objectParamProps.set(index, readProps);
    }
  }

  return { directParamIndices, objectParamProps };
}

function collectFileBindings(
  relPath: string,
  sourceFile: ts.SourceFile,
  options?: {
    readonly crossFile?: {
      readonly index: CrossFileIndex;
      readonly knownRelPaths: ReadonlySet<string>;
    };
    readonly inferReaders?: boolean;
  },
): FileBindings {
  const bindings: FileBindings = {
    loginPathBindings: new Set<string>(),
    loginObjectProps: new Map<string, Set<string>>(),
    loginArrayBindings: new Set<string>(),
    loginPathFunctions: new Set<string>(),
    stringBindings: new Map<string, string>(),
    objectStringBindings: new Map<string, Map<string, string>>(),
    readCallNames: new Set<string>(READ_CALL_NAMES),
    readerFunctions: new Map<string, ReaderFunctionSignature>(),
  };

  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause) continue;
    const resolved = options?.crossFile
      ? resolveRelativeImport(relPath, spec, options.crossFile.knownRelPaths)
      : undefined;
    const importedProducers = resolved
      ? options?.crossFile?.index.exportedPathProducers.get(resolved)
      : undefined;
    const importedReaders = resolved
      ? options?.crossFile?.index.exportedReaders.get(resolved)
      : undefined;

    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        const importedName = element.propertyName ? element.propertyName.text : element.name.text;
        const localName = element.name.text;
        if (READ_CALL_NAMES.has(importedName)) {
          bindings.readCallNames.add(localName);
        }
        if (importedProducers?.has(importedName)) {
          bindings.loginPathFunctions.add(localName);
        }
        const readerSig = importedReaders?.get(importedName);
        if (readerSig !== undefined) {
          addReaderSignature(bindings.readerFunctions, localName, readerSig);
        }
      }
    }
  }

  const fileHasLoginPath =
    LOGIN_FILE_TEXT_HINT.test(sourceFile.text) || bindings.loginPathFunctions.size > 0;
  const shouldInferReaders =
    (options?.inferReaders ?? fileHasLoginPath) &&
    (READ_CALL_TEXT_HINT.test(sourceFile.text) || bindings.readerFunctions.size > 0);

  for (let iteration = 0; iteration < 8; iteration += 1) {
    let changed = false;

    const visit = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name) {
        const fnName = node.name.text;
        if (
          fileHasLoginPath &&
          functionReturnsLoginPath(node, bindings) &&
          !bindings.loginPathFunctions.has(fnName)
        ) {
          bindings.loginPathFunctions.add(fnName);
          changed = true;
        }
        if (shouldInferReaders) {
          const sig = inferReaderSignature(node, bindings.readCallNames, bindings.readerFunctions);
          if (addReaderSignature(bindings.readerFunctions, fnName, sig)) {
            changed = true;
          }
        }
      }

      if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrapExpression(node.initializer);
        if (ts.isIdentifier(node.name)) {
          const varName = node.name.text;

          const boundString = resolveStringExpression(init, bindings);
          if (boundString !== undefined && bindings.stringBindings.get(varName) !== boundString) {
            bindings.stringBindings.set(varName, boundString);
            changed = true;
          }

          if (
            fileHasLoginPath &&
            isLoginFilePathExpression(init, bindings) &&
            !bindings.loginPathBindings.has(varName)
          ) {
            bindings.loginPathBindings.add(varName);
            changed = true;
          }

          if (ts.isObjectLiteralExpression(init)) {
            for (const prop of init.properties) {
              if (ts.isPropertyAssignment(prop)) {
                const propName = propertyNameText(prop.name);
                if (propName === undefined) continue;
                const propStr = resolveStringExpression(prop.initializer, bindings);
                if (propStr !== undefined) {
                  let strProps = bindings.objectStringBindings.get(varName);
                  if (!strProps) {
                    strProps = new Map();
                    bindings.objectStringBindings.set(varName, strProps);
                  }
                  if (strProps.get(propName) !== propStr) {
                    strProps.set(propName, propStr);
                    changed = true;
                  }
                }
                if (
                  fileHasLoginPath &&
                  isLoginFilePathExpression(prop.initializer, bindings) &&
                  addObjectProp(bindings.loginObjectProps, varName, propName)
                ) {
                  changed = true;
                }
              } else if (ts.isShorthandPropertyAssignment(prop)) {
                const propName = prop.name.text;
                if (
                  fileHasLoginPath &&
                  bindings.loginPathBindings.has(propName) &&
                  addObjectProp(bindings.loginObjectProps, varName, propName)
                ) {
                  changed = true;
                }
              }
            }
          }

          if (fileHasLoginPath && ts.isArrayLiteralExpression(init)) {
            const hasLoginElement = init.elements.some(
              (el) =>
                !ts.isOmittedExpression(el) &&
                !ts.isSpreadElement(el) &&
                isLoginFilePathExpression(el, bindings),
            );
            if (hasLoginElement && !bindings.loginArrayBindings.has(varName)) {
              bindings.loginArrayBindings.add(varName);
              changed = true;
            }
          }

          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
            if (
              fileHasLoginPath &&
              functionReturnsLoginPath(init, bindings) &&
              !bindings.loginPathFunctions.has(varName)
            ) {
              bindings.loginPathFunctions.add(varName);
              changed = true;
            }
            if (shouldInferReaders) {
              const sig = inferReaderSignature(
                init,
                bindings.readCallNames,
                bindings.readerFunctions,
              );
              if (addReaderSignature(bindings.readerFunctions, varName, sig)) {
                changed = true;
              }
            }
          }
        } else if (
          fileHasLoginPath &&
          ts.isObjectBindingPattern(node.name) &&
          ts.isIdentifier(init)
        ) {
          const objProps = bindings.loginObjectProps.get(init.text);
          if (objProps) {
            for (const el of node.name.elements) {
              if (!ts.isIdentifier(el.name)) continue;
              const propName = el.propertyName ? propertyNameText(el.propertyName) : el.name.text;
              if (
                propName !== undefined &&
                objProps.has(propName) &&
                !bindings.loginPathBindings.has(el.name.text)
              ) {
                bindings.loginPathBindings.add(el.name.text);
                changed = true;
              }
            }
          }
        }
      }

      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = unwrapExpression(node.left);
        const right = unwrapExpression(node.right);
        if (ts.isIdentifier(left)) {
          const boundString = resolveStringExpression(right, bindings);
          if (boundString !== undefined && bindings.stringBindings.get(left.text) !== boundString) {
            bindings.stringBindings.set(left.text, boundString);
            changed = true;
          }
          if (
            fileHasLoginPath &&
            isLoginFilePathExpression(right, bindings) &&
            !bindings.loginPathBindings.has(left.text)
          ) {
            bindings.loginPathBindings.add(left.text);
            changed = true;
          }
        } else if (fileHasLoginPath) {
          const member = memberAccessKeys(left);
          if (
            member !== undefined &&
            isLoginFilePathExpression(right, bindings) &&
            addObjectProp(bindings.loginObjectProps, member.object, member.property)
          ) {
            changed = true;
          }
        }
      }

      if (fileHasLoginPath && ts.isForOfStatement(node)) {
        const iterable = unwrapExpression(node.expression);
        const iteratesLoginFiles =
          (ts.isIdentifier(iterable) && bindings.loginArrayBindings.has(iterable.text)) ||
          (ts.isArrayLiteralExpression(iterable) &&
            iterable.elements.some(
              (el) =>
                !ts.isOmittedExpression(el) &&
                !ts.isSpreadElement(el) &&
                isLoginFilePathExpression(el, bindings),
            ));
        if (iteratesLoginFiles && ts.isVariableDeclarationList(node.initializer)) {
          for (const decl of node.initializer.declarations) {
            if (ts.isIdentifier(decl.name) && !bindings.loginPathBindings.has(decl.name.text)) {
              bindings.loginPathBindings.add(decl.name.text);
              changed = true;
            }
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    if (!changed) break;
  }

  return bindings;
}

function collectExportedSummaries(
  relPath: string,
  sourceFile: ts.SourceFile,
  index: CrossFileIndex,
  knownRelPaths: ReadonlySet<string>,
  inferReaders: boolean,
): boolean {
  const bindings = collectFileBindings(relPath, sourceFile, {
    crossFile: { index, knownRelPaths },
    inferReaders,
  });
  let changed = false;

  const exportedNames = new Set<string>();
  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && hasExportModifier(stmt)) {
      exportedNames.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) exportedNames.add(decl.name.text);
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) {
        const localName = el.propertyName ? el.propertyName.text : el.name.text;
        const exportedName = el.name.text;
        if (bindings.loginPathFunctions.has(localName)) {
          let set = index.exportedPathProducers.get(relPath);
          if (!set) {
            set = new Set();
            index.exportedPathProducers.set(relPath, set);
          }
          if (!set.has(exportedName)) {
            set.add(exportedName);
            changed = true;
          }
        }
        const sig = bindings.readerFunctions.get(localName);
        if (sig !== undefined) {
          let readers = index.exportedReaders.get(relPath);
          if (!readers) {
            readers = new Map();
            index.exportedReaders.set(relPath, readers);
          }
          if (addReaderSignature(readers, exportedName, sig)) {
            changed = true;
          }
        }
      }
    }
  }

  for (const name of exportedNames) {
    if (bindings.loginPathFunctions.has(name)) {
      let set = index.exportedPathProducers.get(relPath);
      if (!set) {
        set = new Set();
        index.exportedPathProducers.set(relPath, set);
      }
      if (!set.has(name)) {
        set.add(name);
        changed = true;
      }
    }
    const sig = bindings.readerFunctions.get(name);
    if (sig !== undefined) {
      let readers = index.exportedReaders.get(relPath);
      if (!readers) {
        readers = new Map();
        index.exportedReaders.set(relPath, readers);
      }
      if (addReaderSignature(readers, name, sig)) {
        changed = true;
      }
    }
  }

  return changed;
}

function containsKeychainSubcommand(text: string): boolean {
  return KEYCHAIN_SUBCOMMANDS.some((subcommand) => text.includes(subcommand));
}

function expressionContainsKeychainSubcommand(
  node: ts.Expression,
  bindings: FileBindings,
): boolean {
  const resolved = resolveStringExpression(node, bindings);
  if (resolved !== undefined) return containsKeychainSubcommand(resolved);
  const unwrapped = unwrapExpression(node);
  if (ts.isTemplateExpression(unwrapped)) {
    if (containsKeychainSubcommand(unwrapped.head.text)) return true;
    return unwrapped.templateSpans.some(
      (span) =>
        containsKeychainSubcommand(span.literal.text) ||
        expressionContainsKeychainSubcommand(span.expression, bindings),
    );
  }
  if (ts.isArrayLiteralExpression(unwrapped)) {
    return unwrapped.elements.some(
      (element) =>
        !ts.isOmittedExpression(element) &&
        !ts.isSpreadElement(element) &&
        expressionContainsKeychainSubcommand(element, bindings),
    );
  }
  return false;
}

function expressionMatchesCredentialShell(
  node: ts.Expression,
  bindings: FileBindings,
): string | undefined {
  const resolved = resolveStringExpression(node, bindings);
  if (resolved !== undefined) {
    if (CREDENTIAL_BINARY_BASENAME_PATTERN.test(resolved)) {
      return `invokes OS credential store command "${resolved}"`;
    }
    if (CREDENTIAL_SHELL_PATTERN.test(resolved)) {
      return `invokes OS credential store command in "${resolved}"`;
    }
    return undefined;
  }
  const unwrapped = unwrapExpression(node);
  if (ts.isTemplateExpression(unwrapped)) {
    const parts = [unwrapped.head.text, ...unwrapped.templateSpans.map((s) => s.literal.text)].join(
      " ",
    );
    if (CREDENTIAL_SHELL_PATTERN.test(parts)) {
      return "invokes OS credential store command in template string";
    }
  }
  return undefined;
}

function isSecurityInvocation(call: ts.CallExpression, bindings: FileBindings): string | undefined {
  const callName = calleeName(call.expression) ?? "";
  const looksLikeExec =
    /^(?:exec|execFile|execFileSync|execSync|spawn|spawnSync|make|run|runCommand|command)$/u.test(
      callName,
    );

  for (let index = 0; index < call.arguments.length; index += 1) {
    const arg = call.arguments[index]!;
    const resolved = resolveStringExpression(arg, bindings);
    if (resolved !== undefined) {
      if (KEYRING_PACKAGES.has(resolved)) {
        return `loads credential store package "${resolved}"`;
      }
      if (CREDENTIAL_BINARY_BASENAME_PATTERN.test(resolved)) {
        return `invokes OS credential store command "${resolved}"`;
      }
      if (looksLikeExec && CREDENTIAL_SHELL_PATTERN.test(resolved)) {
        return `invokes OS credential store command in "${resolved}"`;
      }
      if (SECURITY_BINARY_PATTERN.test(resolved)) {
        const siblingArgs = call.arguments.slice(index + 1);
        const hasKeychainArg = siblingArgs.some((sibling) => {
          if (expressionContainsKeychainSubcommand(sibling, bindings)) return true;
          const unwrapped = unwrapExpression(sibling);
          if (ts.isArrayLiteralExpression(unwrapped)) {
            return unwrapped.elements.some((el) => {
              if (ts.isOmittedExpression(el) || ts.isSpreadElement(el)) return false;
              const value = resolveStringExpression(el, bindings);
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

    if (looksLikeExec) {
      const shellMatch = expressionMatchesCredentialShell(arg, bindings);
      if (shellMatch !== undefined) return shellMatch;
    }

    if (expressionContainsKeychainSubcommand(arg, bindings)) {
      return "invokes macOS Keychain subcommand";
    }

    const unwrapped = unwrapExpression(arg);
    if (ts.isObjectLiteralExpression(unwrapped)) {
      for (const prop of unwrapped.properties) {
        const propName = ts.isPropertyAssignment(prop)
          ? propertyNameText(prop.name)
          : ts.isShorthandPropertyAssignment(prop)
            ? prop.name.text
            : undefined;
        const propExpr = ts.isPropertyAssignment(prop)
          ? prop.initializer
          : ts.isShorthandPropertyAssignment(prop)
            ? prop.name
            : undefined;
        if (propName === undefined || propExpr === undefined) continue;
        if (propName === "command" || propName === "file" || propName === "executable") {
          const cmd = resolveStringExpression(propExpr, bindings);
          if (
            cmd !== undefined &&
            (CREDENTIAL_BINARY_BASENAME_PATTERN.test(cmd) || SECURITY_BINARY_PATTERN.test(cmd))
          ) {
            return `configures OS credential store command "${cmd}"`;
          }
        }
        if (propName === "args" && expressionContainsKeychainSubcommand(propExpr, bindings)) {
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
    readonly crossFile?: {
      readonly index: CrossFileIndex;
      readonly knownRelPaths: ReadonlySet<string>;
    };
  },
): Array<GuardViolation> {
  const allowLoginFileRead = options?.allowLoginFileRead ?? LOGIN_FILE_READ_ALLOWLIST.has(relPath);
  const allowCredentialStore =
    options?.allowCredentialStore ?? CREDENTIAL_STORE_ALLOWLIST.has(relPath);
  const sourceFile = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true);
  const bindings = collectFileBindings(
    relPath,
    sourceFile,
    options?.crossFile ? { crossFile: options.crossFile } : undefined,
  );
  const violations: Array<GuardViolation> = [];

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

    if (ts.isCallExpression(node)) {
      // Dynamic import("@napi-rs/keyring") / import("keytar")
      if (
        !allowCredentialStore &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length > 0
      ) {
        const spec = resolveStringExpression(node.arguments[0]!, bindings);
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
        const matchedReader = isCallReadingExpression(
          node,
          (arg) => isLoginFilePathExpression(arg, bindings),
          bindings.readCallNames,
          bindings.readerFunctions,
        );
        if (matchedReader !== undefined) {
          violations.push({
            file: relPath,
            line: lineOf(node),
            kind: "login-file-read",
            detail: `passes auth.json/.credentials.json path to ${matchedReader}()`,
          });
        }
      }

      if (!allowCredentialStore) {
        const credentialDetail = isSecurityInvocation(node, bindings);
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

function buildCrossFileIndex(filesByRelPath: ReadonlyMap<string, string>): {
  readonly index: CrossFileIndex;
  readonly candidateRelPaths: Set<string>;
} {
  const knownRelPaths = new Set(filesByRelPath.keys());
  const parsedCache = new Map<string, ts.SourceFile>();
  const index: CrossFileIndex = {
    exportedPathProducers: new Map(),
    exportedReaders: new Map(),
  };

  const getParsed = (relPath: string): ts.SourceFile => {
    let sf = parsedCache.get(relPath);
    if (!sf) {
      sf = ts.createSourceFile(relPath, filesByRelPath.get(relPath)!, ts.ScriptTarget.Latest, true);
      parsedCache.set(relPath, sf);
    }
    return sf;
  };

  // Pass 1A: discover exported login-file path producers (starting from files
  // mentioning auth.json/.credentials.json and propagating to importers).
  const pathCandidateFiles = new Set<string>();
  for (const [relPath, content] of filesByRelPath) {
    if (LOGIN_FILE_TEXT_HINT.test(content)) {
      pathCandidateFiles.add(relPath);
    }
  }

  for (let round = 0; round < 4; round += 1) {
    let changed = false;
    for (const relPath of pathCandidateFiles) {
      if (collectExportedSummaries(relPath, getParsed(relPath), index, knownRelPaths, false)) {
        changed = true;
      }
    }
    const producerNames = new Set<string>();
    for (const names of index.exportedPathProducers.values()) {
      for (const name of names) producerNames.add(name);
    }
    if (producerNames.size > 0) {
      const producerPattern = new RegExp(`\\b(?:${[...producerNames].join("|")})\\b`, "u");
      for (const [relPath, content] of filesByRelPath) {
        if (!pathCandidateFiles.has(relPath) && producerPattern.test(content)) {
          pathCandidateFiles.add(relPath);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  // Pass 1B: discover exported reader functions in modules directly imported by
  // login-path candidate files (and any reader helpers they delegate to).
  const directImports = new Set<string>(pathCandidateFiles);
  for (const relPath of pathCandidateFiles) {
    const sf = getParsed(relPath);
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const resolved = resolveRelativeImport(relPath, stmt.moduleSpecifier.text, knownRelPaths);
      if (resolved !== undefined) directImports.add(resolved);
    }
  }
  const readerCandidateFiles = new Set<string>();
  for (const relPath of directImports) {
    const content = filesByRelPath.get(relPath);
    if (content !== undefined && READ_CALL_TEXT_HINT.test(content)) {
      readerCandidateFiles.add(relPath);
    }
  }
  for (let round = 0; round < 3; round += 1) {
    let changed = false;
    for (const relPath of readerCandidateFiles) {
      if (collectExportedSummaries(relPath, getParsed(relPath), index, knownRelPaths, true)) {
        changed = true;
      }
    }
    for (const relPath of directImports) {
      if (readerCandidateFiles.has(relPath)) continue;
      const sf = getParsed(relPath);
      for (const stmt of sf.statements) {
        if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
        const resolved = resolveRelativeImport(relPath, stmt.moduleSpecifier.text, knownRelPaths);
        if (resolved !== undefined && index.exportedReaders.has(resolved)) {
          readerCandidateFiles.add(relPath);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  const candidateRelPaths = new Set<string>(pathCandidateFiles);
  for (const [relPath, content] of filesByRelPath) {
    if (CREDENTIAL_STORE_TEXT_HINT.test(content)) {
      candidateRelPaths.add(relPath);
    }
  }

  return { index, candidateRelPaths };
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

    const filesByRelPath = new Map<string, string>();
    for (const fullPath of files) {
      filesByRelPath.set(normalizeRelPath(fullPath), NodeFS.readFileSync(fullPath, "utf8"));
    }
    const knownRelPaths = new Set(filesByRelPath.keys());
    const { index, candidateRelPaths } = buildCrossFileIndex(filesByRelPath);

    const violations: Array<GuardViolation> = [];
    for (const relPath of [...candidateRelPaths].sort()) {
      violations.push(
        ...scanSourceText(relPath, filesByRelPath.get(relPath)!, {
          crossFile: { index, knownRelPaths },
        }),
      );
    }

    expect(violations).toEqual([]);

    // Confirm cross-file detection actually flags the pre-existing out-of-scope callers when not allowlisted.
    for (const crossFileCaller of [
      "apps/server/src/usage/UsageService.ts",
      "apps/server/src/provider/Drivers/MuseDriver.ts",
    ]) {
      const detected = scanSourceText(crossFileCaller, filesByRelPath.get(crossFileCaller)!, {
        allowLoginFileRead: false,
        crossFile: { index, knownRelPaths },
      }).filter((v) => v.kind === "login-file-read");
      expect(detected.length, crossFileCaller).toBeGreaterThan(0);
    }
  });

  it("catches direct, indirect, wrapper, and credential-store calls", () => {
    const loginReadSamples = [
      `fs.readFileString(path.join(home, "auth.json"));`,
      `NodeFSP.readFile(join(home, ".claude/.credentials.json"), "utf8");`,
      `const authPath = path.join(codexHome, "auth.json"); host.readText(authPath);`,
      "NodeFS.createReadStream(`${home}/.claude/.credentials.json`);",
      `NodeFS.readFileSync("/tmp/auth.json");`,
      `fs.open(path.join(dir, "auth.json"));`,
      `NodeFS.openSync(path.join(dir, "auth.json"), "r");`,
      `fs.stream(path.join(dir, ".credentials.json"));`,
      `import { readFile as rf } from "node:fs/promises"; rf(path.join(home, "auth.json"), "utf8");`,
      `fs.readFile(override ?? path.join(home, "auth.json"));`,
      `fs.readFile(override || path.join(home, ".credentials.json"));`,
      `let p; p = path.join(home, "auth.json"); fs.readFile(p);`,
      `function load() { return fs.readFile(AUTH_FILE); } const AUTH_FILE = path.join(home, "auth.json");`,
      `const paths = { auth: path.join(home, "auth.json") }; fs.readFile(paths.auth);`,
      `const authPath = (h: string) => path.join(h, "auth.json"); fs.readFile(authPath(home));`,
      `for (const n of ["auth.json", ".credentials.json"]) fs.readFile(path.join(home, n));`,
      `const filePath = path.join(home, "auth.json"); watchLoginChanges({ filePath, readIdentity, onChange });`,
      `function readIdentityFile(fs: FileSystem, _p: string, filePath: string) { return fs.readFileString(filePath); } const authPath = path.join(codexHome, "auth.json"); readIdentityFile(fs, "codex", authPath);`,
      `const p = path.join(dir, "auth.json"); loginFileMark(p);`,
      `const p = path.join(dir, "auth.json"); readLoginIdentity(p, parse);`,
      `const p = path.join(dir, "auth.json"); watchLoginChanges({ filePath: p, readIdentity: parse, onChange });`,
    ];
    const credentialStoreSamples = [
      `host.exec("security", ["find-generic-password", "-s", "Claude Code-credentials"]);`,
      `const SEC = "/usr/bin/security"; spawn(SEC, ["-i"]);`,
      `execFile("secret-tool", ["lookup", "service", "codex"]);`,
      `exec("secret-tool lookup service codex");`,
      `execFile("cmdkey", ["/list"]);`,
      `execFile("C:\\\\Windows\\\\System32\\\\cmdkey.exe", ["/list"]);`,
      `import { AsyncEntry } from "@napi-rs/keyring";`,
      `const k = require("keytar");`,
    ];

    for (const [kind, samples] of [
      ["login-file-read", loginReadSamples],
      ["credential-store", credentialStoreSamples],
    ] as const) {
      for (const code of samples) {
        const found = scanSourceText("apps/server/src/example.ts", code, {
          allowLoginFileRead: false,
          allowCredentialStore: false,
        });
        expect(found.length, code).toBeGreaterThan(0);
        expect(
          found.every((v) => v.kind === kind),
          code,
        ).toBe(true);
      }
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
