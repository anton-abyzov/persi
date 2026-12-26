import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

// Programs that ship in the Windows system folder and exist on no other system, so a bare name
// can only mean "start the Windows one". tar, curl and similar cross-platform names are left out.
const TOOLS =
  /^(?:cmd|conhost|cscript|icacls|msiexec|powershell|pwsh|reg|robocopy|rundll32|schtasks|takeown|taskkill|tasklist|wmic|wscript)(\.exe)?$/iu;
const COMSPEC = /^comspec$/iu;
// Properties that name the program to start.
const PROGRAM_KEYS = new Set(["command", "file", "executable", "program", "shell"]);
// Calls that build a full path, look at a name or show it.
const NAME_ONLY_CALLS =
  /^(?:windowsSystem32Path|debug|error|info|label|log|trace|warn|join|resolve|basename|normalize|endsWith|startsWith|includes|indexOf|has|equals|test|replace|split|is[A-Z]\w*)$/u;

// Calls that can only start a program, whatever comes after its name.
const LAUNCHERS = /^(?:spawn|spawnSync|execFile|execFileSync|fork)$/u;

const helperFor = (tool: string) => {
  const name = tool.toLowerCase().replace(/\.exe$/u, "");
  if (name === "powershell") return "windowsPowerShellPath()";
  if (name === "pwsh") return "windowsPwshPath()";
  return `windowsSystem32Path("${name}.exe")`;
};
const bareMessage = (tool: string) =>
  `Windows looks for a bare "${tool}" in the working folder first, so a file left there would run instead. Start it by full path with ${helperFor(tool)} from apps/server/src/process/windowsSystemTools.ts, or an equal System32 path outside the server.`;
const comSpecMessage =
  'ComSpec comes from the environment and can name any program. Use windowsSystem32Path("cmd.exe") from apps/server/src/process/windowsSystemTools.ts, or an equal System32 path outside the server.';

const calleeName = (node: unknown): string => {
  const callee = Option.getOrUndefined(unwrapExpression(node));
  if (callee?.type === "Identifier") return callee.name;
  if (callee?.type !== "MemberExpression") return "";
  return Option.getOrElse(getPropertyName(callee.property), () => "");
};

/** The outermost expression that can have this literal as its value: a ternary, `??` or `||`. */
const valueRoot = (node: ESTree.Node): ESTree.Node => {
  let current = node;
  for (;;) {
    const parent = current.parent;
    if (!parent) return current;
    const passes =
      (parent.type === "ConditionalExpression" && parent.test !== current) ||
      parent.type === "LogicalExpression" ||
      parent.type === "ParenthesizedExpression" ||
      parent.type === "TSAsExpression" ||
      parent.type === "TSSatisfiesExpression";
    if (!passes) return current;
    current = parent;
  }
};

/**
 * Whether the value at `root` names a program to start. A name without .exe needs a call that only
 * starts programs, or an argument list beside it.
 */
const startsProgram = (
  root: ESTree.Node,
  withExtension: boolean,
  isList: (node: unknown) => boolean,
): boolean => {
  const parent = root.parent;
  if (!parent) return false;
  if (parent.type === "CallExpression" || parent.type === "NewExpression") {
    if (parent.arguments[0] !== root) return false;
    const callee = calleeName(parent.callee);
    if (NAME_ONLY_CALLS.test(callee)) return false;
    return withExtension || LAUNCHERS.test(callee) || isList(parent.arguments[1]);
  }
  if (parent.type === "Property") {
    if (parent.value !== root) return false;
    if (!PROGRAM_KEYS.has(Option.getOrElse(getPropertyName(parent.key), () => ""))) return false;
    if (withExtension) return true;
    return (
      parent.parent.type === "ObjectExpression" &&
      parent.parent.properties.some(
        (property) =>
          property.type === "Property" &&
          Option.getOrUndefined(getPropertyName(property.key)) === "args",
      )
    );
  }
  if (!withExtension) return false;
  if (parent.type === "AssignmentExpression") return parent.right === root;
  if (parent.type === "ArrowFunctionExpression") return parent.body === root;
  return parent.type === "ReturnStatement";
};

/**
 * Windows searches the current folder before PATH for a program given by name only, and the
 * server's children run in project folders. Reports a Windows system tool started by its bare
 * name, and any read of ComSpec. Comparing or listing the names is fine.
 */
export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow starting Windows system tools by bare name or from ComSpec.",
    },
  },
  create(context) {
    const variableOf = (node: ESTree.Node, name: string): any => {
      let scope: any = context.sourceCode.getScope(node);
      while (scope && !scope.set.get(name)) scope = scope.upper;
      return scope?.set.get(name);
    };
    /** An array, written in place or kept in a variable. */
    const isList = (node: unknown): boolean => {
      const value = Option.getOrUndefined(unwrapExpression(node));
      if (value?.type !== "Identifier") return value?.type === "ArrayExpression";
      const declaration = variableOf(value, value.name)?.defs[0]?.node;
      return (
        declaration?.type === "VariableDeclarator" &&
        Option.getOrUndefined(unwrapExpression(declaration.init))?.type === "ArrayExpression"
      );
    };
    /**
     * Where a value kept in a variable is started: `const file = "reg.exe"` and then
     * `spawn(file, ...)`, also through a second name. Showing it is fine.
     */
    const laterStarts = (
      root: ESTree.Node,
      withExtension: boolean,
      seen = new Set<unknown>(),
    ): ESTree.Node[] => {
      const parent = root.parent;
      if (parent?.type !== "VariableDeclarator" || parent.init !== root) return [];
      if (parent.id.type !== "Identifier") return [];
      const variable = variableOf(root, parent.id.name);
      if (!variable || seen.has(variable)) return [];
      seen.add(variable);
      return variable.references.flatMap(({ identifier }: { identifier: ESTree.Node }) => {
        if (identifier === parent.id) return [];
        const use = valueRoot(identifier);
        const type = use.parent?.type;
        if (type === "VariableDeclarator") return laterStarts(use, withExtension, seen);
        const passed = type === "CallExpression" || type === "NewExpression" || type === "Property";
        return passed && startsProgram(use, withExtension, isList) ? [identifier] : [];
      });
    };
    return {
      Literal(node) {
        if (typeof node.value !== "string") return;
        const tool = TOOLS.exec(node.value);
        if (!tool) return;
        const root = valueRoot(node);
        const withExtension = tool[1] !== undefined;
        const starts = startsProgram(root, withExtension, isList)
          ? [node]
          : laterStarts(root, withExtension);
        for (const start of starts) {
          context.report({ node: start, message: bareMessage(node.value) });
        }
      },
      MemberExpression(node) {
        const name = Option.getOrUndefined(getPropertyName(node.property));
        if (name === undefined || !COMSPEC.test(name)) return;
        const parent = node.parent;
        if (parent.type === "AssignmentExpression" && parent.left === node) return;
        if (parent.type === "UnaryExpression" && parent.operator === "delete") return;
        context.report({ node, message: comSpecMessage });
      },
    };
  },
});
