import type { NodePath, PluginObj } from "@babel/core";
import type { RolldownBabelPreset } from "@rolldown/plugin-babel";

type Node = NodePath["node"];
type NodeOf<Type extends Node["type"]> = Extract<Node, { type: Type }>;
type Program = NodePath<NodeOf<"Program">>;
type FunctionLiteral = NodePath<NodeOf<"ArrowFunctionExpression" | "FunctionExpression">>;
type Variable = NodePath["scope"]["bindings"][string];

/**
 * Keeps old renders out of memory.
 *
 * V8 gives all functions made in one render a single shared object with every variable
 * any of them names. A callback that React keeps from an earlier render keeps that whole
 * object: the lists of that render, and its other callbacks, which may be older still and
 * keep renders of their own. Two callbacks that change at different times link every render
 * back to the first. The React Compiler keeps functions in memo slots instead of hooks,
 * which leaks the same way.
 *
 * This step lets a function at module level make each kept function. There it shares
 * nothing with the render and holds only the variables it names itself:
 *
 *     const open = useCallback((id) => show(project, id), [project, show]);
 *
 * becomes
 *
 *     const open = useCallback(_cb(show, project), [project, show]);
 *     function _cb(show, project) { return (id) => show(project, id); } // at module level
 *
 * The function is made at the same moment and as often as before, so identities and
 * dependency lists stay as written. What changes is when it reads its variables: as it is
 * made, not as it is called. A function for which that matters stays (`canMove`).
 */
export function scopeFreeCallbacks(): PluginObj {
  return {
    name: "studio-scope-free-callbacks",
    visitor: {
      Program: {
        // On exit: the React Compiler does its work on enter.
        exit(program) {
          const kept = keptFunctions(program);
          if (kept.length === 0) return;
          listVariables(program);
          const moves = planMoves(program, kept);
          if (moves.length === 0) return;

          const uses = usesOfModuleNames(program);
          const factories = moves.map(({ fn, names }) => {
            const { node } = fn;
            const factory = program.scope.generateUid("cb");
            fn.replaceWith(callOf(factory, names, node.loc));
            uses.set(factory, 1);
            return declarationOf(factory, names, node);
          });
          program.pushContainer("body", factories);
          listVariables(program);
          checkUses(program, uses);
        },
      },
    },
  };
}

/**
 * The functions that stay in memory after a render: those of useCallback, those a useMemo
 * makes, and in compiled code all, as the compiler gives each a memo slot. Which of them link
 * renders does not show in one file: the way back often runs through a custom hook.
 */
function keptFunctions(program: Program): ReadonlyArray<FunctionLiteral> {
  // Compiled code asks for its memo slots first: `const $ = _c(12)`.
  const memoCache = new Set<string>();
  for (const statement of program.node.body)
    if (
      statement.type === "ImportDeclaration" &&
      statement.source.value === "react/compiler-runtime"
    )
      for (const { local } of statement.specifiers) memoCache.add(local.name);
  const compiled = new Set<Node | undefined>();
  const literals: Array<FunctionLiteral> = [];
  // How many functions each function makes.
  const made = new Map<Node | undefined, number>();
  program.traverse({
    CallExpression(path) {
      const { callee } = path.node;
      if (callee.type === "Identifier" && memoCache.has(callee.name))
        compiled.add(path.getFunctionParent()?.node);
    },
    Function(path) {
      const maker = path.getFunctionParent()?.node;
      made.set(maker, (made.get(maker) ?? 0) + 1);
      if (path.isArrowFunctionExpression() || path.isFunctionExpression()) literals.push(path);
    },
  });
  return literals.filter((fn) => {
    const render = fn.getFunctionParent()?.node;
    // The only function of a render shares with nobody. One called in place is not kept.
    if (made.get(render) === 1 || fn.key === "callee") return false;
    const hook = hookGiven(fn);
    return (
      compiled.has(render) || hook === "useCallback" || (hook === "useMemo" && made.has(fn.node))
    );
  });
}

/** The name of the hook in `useCallback(fn, deps)` or `React.useCallback(fn, deps)`. */
function hookGiven({ key, listKey, parent }: FunctionLiteral): string | null {
  if (parent.type !== "CallExpression" || listKey !== "arguments" || key !== 0) return null;
  const callee = parent.callee.type === "MemberExpression" ? parent.callee.property : parent.callee;
  return callee.type === "Identifier" && parent.arguments.length > 1 ? callee.name : null;
}

/** Lists the variables of each function anew, with what Babel leaves out. */
function listVariables(program: Program): void {
  program.scope.crawl();
  program.traverse({
    // An enum inside a function.
    TSEnumDeclaration(path) {
      if (path.getFunctionParent()) path.scope.registerBinding("const", path.get("id"), path);
    },
    // An assignment through a type: `count!++`, `(rows as Row[]) = next`, `[first!] = rows`.
    // Every variable of a function that the target names counts, also one only read there.
    // Those of the module do not matter to a move, and `checkUses` compares how often they occur.
    "AssignmentExpression|UpdateExpression|ForXStatement"(path) {
      const target = path.get(path.isUpdateExpression() ? "argument" : "left") as NodePath;
      if (!target.isTypeScript() && !target.isPattern()) return;
      target.traverse({
        ReferencedIdentifier({ node, scope }) {
          const variable = scope.getBinding(node.name);
          if (variable && !variable.scope.path.isProgram()) variable.reassign(path);
        },
      });
    },
  });
}

/** Decides which functions move. Outer ones come first; what is inside one moves with it. */
function planMoves(program: Program, kept: ReadonlyArray<FunctionLiteral>) {
  const moves: Array<{ fn: FunctionLiteral; names: ReadonlyArray<string> }> = [];
  // `eval` may read or assign any variable without naming it.
  if (program.scope.hasGlobal("eval")) return moves;
  const candidates = new Map(kept.map((fn) => [fn.node as Node, fn]));
  // Nodes the walk has left: except in a loop, all code that has run when it gets to a function.
  const finished = new Set<Node>();
  program.traverse({
    enter(path) {
      const fn = candidates.get(path.node);
      if (!fn) return;
      const variables = variablesFromAround(fn);
      if (!canMove(fn, variables.values(), finished)) return;
      moves.push({ fn, names: [...variables.keys()] });
      path.skip();
    },
    exit: ({ node }) => void finished.add(node),
  });
  return moves;
}

/** The variables of the functions around `fn` that it uses, by name. */
function variablesFromAround(fn: FunctionLiteral): ReadonlyMap<string, Variable> {
  const variables = new Map<string, Variable>();
  const addUse = (name: string, { scope }: NodePath) => {
    const variable = scope.getBinding(name);
    if (!variable || variable.scope.path.isProgram()) return;
    if (fn.parentPath.scope.getBinding(name) === variable) variables.set(name, variable);
  };
  fn.traverse({
    ReferencedIdentifier: (path) => addUse(path.node.name, path),
    // To Babel, an assigned variable is not a referenced one.
    "AssignmentExpression|UpdateExpression|ForXStatement"(path) {
      for (const name of Object.keys(path.getBindingIdentifiers())) addUse(name, path);
    },
  });
  return variables;
}

/** Whether a function sees the same values if it reads its variables as it is made. */
function canMove(
  fn: FunctionLiteral,
  variables: Iterable<Variable>,
  finished: ReadonlySet<Node>,
): boolean {
  const render = fn.getFunctionParent()?.node;
  if (fn.isArrowFunctionExpression() && namesThis(fn)) return false;
  // Private fields have a name only in their class. The default values of parameters and of
  // a caught value run while the variables beside them are still being made.
  const isSpecialPlace = ({ key, listKey }: NodePath) => listKey === "params" || key === "param";
  if (fn.findParent((path) => path.isClass() || isSpecialPlace(path))) return false;
  const inLoop = fn.findParent((path) => path.node === render || path.isLoop())?.isLoop();
  for (const { kind, path, identifier, scope, constantViolations: assignments } of variables) {
    // A variable from outside the render: nothing here shows when it gets its value.
    if (scope.getFunctionParent()?.block !== render) return false;
    // Another case of a switch may have jumped over the declaration.
    if (scope.path.isSwitchStatement()) return false;
    // Declared later. A function declaration has its value from the start.
    const declaration =
      path.isVariableDeclarator() || path.isClassDeclaration() ? path.node : identifier;
    if (kind !== "hoisted" && !finished.has(declaration)) return false;
    // Assigned later, or at a time that does not show: in another function or a loop.
    const isEarlier = (assignment: NodePath) =>
      !inLoop &&
      finished.has(assignment.node) &&
      assignment.parentPath?.isExpressionStatement() &&
      assignment.getFunctionParent()?.node === render;
    if (!assignments.every(isEarlier)) return false;
  }
  return true;
}

/** An arrow function takes `this`, `arguments` and `new.target` from the function around it. */
function namesThis(fn: FunctionLiteral): boolean {
  let found = false;
  fn.traverse({
    "ThisExpression|Super": () => void (found = true),
    MetaProperty: ({ node }) => void (found ||= node.meta.name === "new"),
    ReferencedIdentifier: ({ node }) =>
      void (found ||= node.name === "arguments" || node.name === "this"),
  });
  return found;
}

// Written out, as the builders of `@babel/core` have the node types of another version.
const identifier = (name: string): NodeOf<"Identifier"> => ({ type: "Identifier", name });

function callOf(
  factory: string,
  names: ReadonlyArray<string>,
  loc: Node["loc"],
): NodeOf<"CallExpression"> {
  return {
    type: "CallExpression",
    callee: identifier(factory),
    arguments: names.map(identifier),
    loc: loc ?? null,
  };
}

/** A declared function, as it exists before any code of the module runs, like the exported ones. */
function declarationOf(
  factory: string,
  names: ReadonlyArray<string>,
  callback: FunctionLiteral["node"],
): NodeOf<"FunctionDeclaration"> {
  return {
    type: "FunctionDeclaration",
    id: identifier(factory),
    params: names.map(identifier),
    body: {
      type: "BlockStatement",
      directives: [],
      body: [{ type: "ReturnStatement", argument: callback }],
    },
    async: false,
    generator: false,
  };
}

/** How often the file uses each variable of the module, and each name that nobody declares. */
function usesOfModuleNames(program: Program): Map<string, number> {
  const uses = new Map(Object.keys(program.scope.globals).map((name) => [name, 0]));
  program.traverse({
    ReferencedIdentifier({ node: { name }, scope }) {
      if (!scope.getBinding(name)) uses.set(name, (uses.get(name) ?? 0) + 1);
    },
  });
  for (const [name, variable] of Object.entries(program.scope.bindings))
    uses.set(name, variable.referencePaths.length + variable.constantViolations.length);
  return uses;
}

/**
 * Stops the build when a moved function lost a variable of its render: its name then has no
 * meaning at module level, or that of a namesake. Without this check, the mistake would show
 * only when somebody uses the callback.
 */
function checkUses(program: Program, expected: ReadonlyMap<string, number>): void {
  for (const [name, uses] of usesOfModuleNames(program))
    if (uses !== expected.get(name))
      throw program.hub.buildError(
        program.scope.globals[name] ?? program.node,
        `apps/web/vite/scopeFreeCallbacks.ts moved a callback to module level that lost its variable "${name}".`,
        Error,
      );
}

/**
 * Runs the step after the React Compiler in the web build, and in the unit tests, so that
 * the component tests cover moved code. The dev server goes without: React Refresh is
 * untested with it, and a session there is short.
 */
export function scopeFreeCallbacksPreset(): RolldownBabelPreset {
  return {
    preset: () => ({ plugins: [scopeFreeCallbacks] }),
    rolldown: {
      // The compiler's own filter. It reads the source, which has no memo slots yet.
      filter: { code: /\b[A-Z]|\buse/ },
      applyToEnvironmentHook: (environment) => environment.config.consumer === "client",
      configResolvedHook: ({ command, mode }) => command === "build" || mode === "test",
    },
  };
}
