import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";
import { getPropertyName, unwrapExpression } from "../utils.ts";

type Node = ESTree.Node;

const MESSAGE =
  "This guard lets the action through when it was not told the value it checks. Refuse on `undefined`, or make the parameter required so every caller has to supply it.";

/** Guards that answer "no" with a value: passing is `false` or `null`. */
const DENIES =
  /^(?:over|exceeds)[A-Z]|^is(?:Over|Blocked|Denied|Refused|Locked|Expired|Revoked|Untrusted|Unsafe|Forbidden)|[rR]efusal|[bB]locked|[dD]enied|^refus/u;
/** Guards that answer "yes": passing is `true`. */
const ALLOWS =
  /(?:Ready|Allowed|Permitted|Approved|Trusted|Authorized|Safe|Verified|Granted|Eligible)$|^(?:may|can|allows?|permits?)[A-Z]|^is(?:Allowed|Trusted|Safe|Authorized|Verified|Approved|Eligible|Permitted)/u;

const unwrap = (node: unknown) => Option.getOrUndefined(unwrapExpression(node));
const name = (node: unknown) => Option.getOrUndefined(getPropertyName(node));

type Guard = ESTree.Function | ESTree.ArrowFunctionExpression;

const guardName = (node: Guard) => {
  if ("id" in node && node.id) return node.id.name;
  let parent = node.parent;
  // `Effect.fn("name")(function* () { ... })`
  while (parent?.type === "CallExpression") parent = parent.parent;
  if (parent?.type === "VariableDeclarator") return name(parent.id);
  return parent?.type === "Property" || parent?.type === "MethodDefinition"
    ? name(parent.key)
    : undefined;
};

/** The names a function's parameters bind. */
const bound = (node: Node | null): Array<string> => {
  if (!node) return [];
  if (node.type === "Identifier") return [node.name];
  if (node.type === "AssignmentPattern") return []; // A default says what an absent value means.
  if (node.type === "ObjectPattern")
    return node.properties.flatMap((item) => bound(item.type === "Property" ? item.value : null));
  return [];
};

/** The parameter that `test` finds absent: `runId === undefined`, `input.basis === undefined`. */
const absent = (raw: Node, parameters: ReadonlySet<string>): boolean => {
  const test = unwrap(raw);
  if (test?.type === "LogicalExpression" && test.operator === "||")
    return absent(test.left, parameters) || absent(test.right, parameters);
  if (test?.type !== "BinaryExpression" || test.operator !== "===") return false;
  const right = unwrap(test.right);
  if (right?.type !== "Identifier" || right.name !== "undefined") return false;
  let left = unwrap(test.left);
  if (left?.type === "MemberExpression") left = unwrap(left.object);
  return left?.type === "Identifier" && parameters.has(left.name);
};

/** A permission or limit check that treats a missing input as passed. */
export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Require guards to refuse when the value they check is unknown." },
  },
  create(context) {
    const check = (node: Guard) => {
      const guard = guardName(node);
      if (!guard || node.body?.type !== "BlockStatement") return;
      const denies = DENIES.test(guard);
      if (!denies && !ALLOWS.test(guard)) return;
      const parameters = new Set(node.params.flatMap((item) => bound(item as Node)));
      const passes = (value: Node | undefined) => {
        // `undefined` in, `undefined` out is a lookup, not a decision.
        if (value?.type !== "Literal") return false;
        return denies ? value.value === false || value.value === null : value.value === true;
      };
      for (const statement of node.body.body) {
        if (statement.type !== "IfStatement" || !absent(statement.test, parameters)) continue;
        const first =
          statement.consequent.type === "BlockStatement"
            ? statement.consequent.body[0]
            : statement.consequent;
        if (first?.type === "ReturnStatement" && passes(unwrap(first.argument)))
          context.report({ node: statement, message: MESSAGE });
      }
    };
    return {
      FunctionDeclaration: check,
      FunctionExpression: check,
      ArrowFunctionExpression: check,
    };
  },
});
