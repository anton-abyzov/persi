import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { unwrapExpression } from "../utils.ts";

// Gathered from every machine: each starts empty and fills as machines answer.
const MACHINE_LISTS = new Set([
  "useProjects",
  "useProject",
  "useThreadRefs",
  "useEnvironmentThreadRefs",
  "useThreadShells",
  "useThreadShell",
  "useThreadShellsForProjectRefs",
]);
// Hooks and variables that say whether those machines have answered.
const SETTLED_HOOK =
  /^use(?=\w*(?:Environment|Machine|Project|Shell|Thread))\w*(?:Bootstrapped|Live|Ready|Settled|Settling|Checking|Reports)$/u;
const SETTLED_NAME = /bootstrap|(?<!un|not)(?:settled|answered)/iu;
const EFFECTS = new Set(["useEffect", "useLayoutEffect"]);
const LOADING_NAME = /^(?:is|are|still)?(?:loading|waiting|pending)/iu;

type Node = ESTree.Node;
interface Marks {
  /** Comes from a machine list. */
  readonly list: Set<string>;
  /** Knows whether the machines have answered. */
  readonly settled: Set<string>;
  /** True when something is missing from a machine list. */
  readonly missing: Set<string>;
}

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const isFunction = (node: Node): node is ESTree.Function | ESTree.ArrowFunctionExpression =>
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression" ||
  node.type === "ArrowFunctionExpression";

/** Visits a node and everything below it; `visit` returns false to skip what is under a node. */
const walk = (node: Node, visit: (node: Node) => boolean): void => {
  if (!visit(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "typeAnnotation") continue;
    for (const child of Array.isArray(value) ? value : [value]) {
      if (isNode(child)) walk(child, visit);
    }
  }
};

/** The variables an expression reads, without property names and object keys. */
const readNames = (node: Node): Set<string> => {
  const names = new Set<string>();
  walk(node, (current) => {
    const inner =
      current.type === "MemberExpression" && !current.computed
        ? current.object
        : current.type === "Property" && !current.computed
          ? current.value
          : undefined;
    if (inner) {
      for (const name of readNames(inner)) names.add(name);
      return false;
    }
    if (current.type === "Identifier") names.add(current.name);
    return true;
  });
  return names;
};

const calledHook = (node: Node): string =>
  node.type === "CallExpression" && node.callee.type === "Identifier" ? node.callee.name : "";

const isNothing = (node: Node): boolean =>
  (node.type === "Literal" && node.value === null) ||
  (node.type === "Identifier" && node.name === "undefined");

const isCount = (node: Node, value: number): boolean =>
  node.type === "Literal" && node.value === value;

const reads = (node: Node, names: ReadonlySet<string>): boolean =>
  [...readNames(node)].some((name) => names.has(name));

const lengthOwner = (node: Node): Node | undefined =>
  node.type === "MemberExpression" &&
  node.property.type === "Identifier" &&
  node.property.name === "length"
    ? node.object
    : undefined;

/** Does this condition, when it comes out as `outcome`, rest on an entry missing from a list? */
const restsOnMissing = (condition: Node, outcome: boolean, marks: Marks): boolean => {
  const node = Option.getOrElse(unwrapExpression(condition), () => condition);
  switch (node.type) {
    case "UnaryExpression":
      return node.operator === "!" && restsOnMissing(node.argument, !outcome, marks);
    case "LogicalExpression":
      return (
        restsOnMissing(node.left, outcome, marks) || restsOnMissing(node.right, outcome, marks)
      );
    case "BinaryExpression": {
      const same = node.operator === "===" || node.operator === "==";
      const differs = node.operator === "!==" || node.operator === "!=";
      const owner = lengthOwner(node.left);
      if (owner) {
        const empty =
          (same && isCount(node.right, 0)) || (node.operator === "<" && isCount(node.right, 1));
        const filled = (differs || node.operator === ">") && isCount(node.right, 0);
        return (outcome ? empty : filled) && reads(owner, marks.list);
      }
      return (outcome ? same : differs) && isNothing(node.right) && reads(node.left, marks.list);
    }
    case "Identifier":
      return outcome ? marks.missing.has(node.name) : marks.list.has(node.name);
    case "MemberExpression": {
      const owner = lengthOwner(node);
      return !outcome && owner !== undefined && reads(owner, marks.list);
    }
    default:
      return false;
  }
};

/** Follows a component's variables to a fixed point. Nested functions are not entered. */
const markVariables = (body: Node): Marks => {
  const declared: Array<{ readonly names: Set<string>; readonly init: Node }> = [];
  walk(body, (node) => {
    if (node.type === "VariableDeclarator" && node.init) {
      declared.push({ names: readNames(node.id), init: node.init });
    }
    return !isFunction(node);
  });
  const marks: Marks = { list: new Set(), settled: new Set(), missing: new Set() };
  const size = () => marks.list.size + marks.settled.size + marks.missing.size;
  for (let before = -1; before !== size();) {
    before = size();
    for (const { names, init } of declared) {
      if (isFunction(init)) continue;
      let list = reads(init, marks.list);
      let settled = reads(init, marks.settled);
      walk(init, (node) => {
        const hook = calledHook(node);
        list ||= MACHINE_LISTS.has(hook);
        settled ||= SETTLED_HOOK.test(hook);
        return true;
      });
      const missing = restsOnMissing(init, true, marks);
      for (const name of names) {
        if (list) marks.list.add(name);
        if (settled || SETTLED_NAME.test(name)) marks.settled.add(name);
        if (missing) marks.missing.add(name);
      }
    }
  }
  return marks;
};

const enclosingFunction = (node: Node): Node | undefined => {
  let current: Node | null = node.parent;
  while (current && !isFunction(current)) current = current.parent;
  return current ?? undefined;
};

/** The conditions that must hold for a node to run, each with the outcome it needs. */
const conditionsFor = (node: Node, root: Node): ReadonlyArray<readonly [Node, boolean]> => {
  const conditions: Array<readonly [Node, boolean]> = [];
  let child = node;
  for (let parent = node.parent; parent && child !== root; child = parent, parent = parent.parent) {
    if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
      if (child !== parent.test) conditions.push([parent.test, child === parent.consequent]);
    } else if (parent.type === "LogicalExpression" && child === parent.right) {
      if (parent.operator !== "??") conditions.push([parent.left, parent.operator === "&&"]);
    } else if (parent.type === "BlockStatement") {
      // `if (found) return;` above it.
      for (const earlier of parent.body) {
        if (earlier === child) break;
        if (earlier.type !== "IfStatement" || earlier.alternate) continue;
        const only =
          earlier.consequent.type === "BlockStatement"
            ? earlier.consequent.body.at(-1)
            : earlier.consequent;
        if (only?.type === "ReturnStatement") conditions.push([earlier.test, false]);
      }
    }
  }
  return conditions;
};

/** `navigate(...)` from the router's hook, or `router.navigate(...)`. */
const leavesPage = (node: Node): boolean => {
  if (node.type !== "CallExpression") return false;
  const callee = node.callee;
  if (callee.type === "Identifier") return callee.name === "navigate";
  return (
    callee.type === "MemberExpression" &&
    callee.property.type === "Identifier" &&
    callee.property.name === "navigate"
  );
};

/**
 * Projects and threads come from several machines, and an entry of a machine that has not
 * answered yet is late, not gone. Reports an effect that leaves the page because such an entry is
 * missing, and a "waiting" flag that is really an empty list, when neither asks whether the
 * machines have answered.
 */
export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require a settled signal before acting on a project or thread missing from a machine list.",
    },
  },
  create(context) {
    const cache = new Map<Node, Marks>();
    const marksFor = (node: Node): Marks | undefined => {
      const owner = enclosingFunction(node);
      if (!owner || !isFunction(owner) || !owner.body) return undefined;
      const known = cache.get(owner);
      if (known) return known;
      const marks = markVariables(owner.body);
      cache.set(owner, marks);
      return marks;
    };
    return {
      CallExpression(node) {
        const effect = node.arguments[0];
        if (!EFFECTS.has(calledHook(node)) || !effect || !isFunction(effect)) return;
        const marks = marksFor(node);
        if (!marks || marks.list.size === 0) return;
        walk(effect, (current) => {
          if (!leavesPage(current)) return true;
          const conditions = conditionsFor(current, effect);
          if (
            conditions.some(([test, outcome]) => restsOnMissing(test, outcome, marks)) &&
            !conditions.some(([test]) => reads(test, marks.settled))
          ) {
            context.report({
              node: current,
              message:
                "This leaves the page because a project or thread is missing, but the list is still filling while machines answer, so a late entry counts as gone. Decide only once `useAllEnvironmentShellsBootstrapped()` or `useEnvironmentShellLive(environmentId)` says the list is complete.",
            });
          }
          return false;
        });
      },
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier" || !node.init || !LOADING_NAME.test(node.id.name)) return;
        const marks = marksFor(node);
        if (!marks || !marks.missing.has(node.id.name) || reads(node.init, marks.settled)) return;
        context.report({
          node: node.id,
          message:
            "A missing project or thread does not mean the list is loading: a partly filled list looks ready, and a deleted entry is waited for forever. Read `useAllEnvironmentShellsBootstrapped()` or `useEnvironmentShellLive(environmentId)` for it.",
        });
      },
    };
  },
});
