import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName } from "../utils.ts";

type Node = { type: string; parent: Node; [key: string]: any };

const TEXT_ATTRIBUTES = /^(?:alt|aria-label|description|label|placeholder|title|tooltip)$/u;
const TRANSLATE = /^(?:t|tx|renderRich)$/u;

const nameOf = (node: Node | undefined): string =>
  Option.getOrElse(getPropertyName(node), () => "");

/** Account text a provider reports: `x.email`, and `auth.login`, which is often an email too. */
const isAccountText = (node: Node): boolean => {
  const name = nameOf(node.property);
  if (name === "email") return true;
  if (name !== "login") return false;
  const owner = node.object.type === "MemberExpression" ? node.object.property : node.object;
  return nameOf(owner) === "auth";
};

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Show an account's email or login only through its mask." },
  },
  create(context) {
    const variableNamed = (node: Node, name: string) => {
      for (
        let scope: any = context.sourceCode.getScope(node as never);
        scope;
        scope = scope.upper
      ) {
        const found = scope.set.get(name);
        if (found) return found;
      }
      return undefined;
    };
    /** Whether the text at `node` reaches the screen or a screen reader as it is. */
    const shown = (node: Node, hops = 0): boolean => {
      const parent = node.parent;
      switch (parent.type) {
        case "ChainExpression":
        case "ParenthesizedExpression":
        case "TSAsExpression":
        case "TSNonNullExpression":
        case "TemplateLiteral":
        case "ArrayExpression":
          return shown(parent, hops);
        case "LogicalExpression":
          return !(parent.operator === "&&" && parent.left === node) && shown(parent, hops);
        case "ConditionalExpression":
          return parent.test !== node && shown(parent, hops);
        case "MemberExpression":
          return (
            parent.object === node &&
            /^(?:filter|join|trim)$/u.test(nameOf(parent.property)) &&
            parent.parent.type === "CallExpression" &&
            shown(parent.parent, hops)
          );
        case "JSXExpressionContainer":
          return parent.parent.type === "JSXAttribute"
            ? TEXT_ATTRIBUTES.test(String(parent.parent.name.name))
            : true;
        // `tx("Signed in as {value}", { value: auth.login })`
        case "Property":
          return (
            parent.value === node &&
            parent.parent.parent.type === "CallExpression" &&
            TRANSLATE.test(nameOf(parent.parent.parent.callee))
          );
        case "ReturnStatement":
          return true;
        case "VariableDeclarator": {
          if (hops > 0 || parent.init !== node || parent.id.type !== "Identifier") return false;
          const variable = variableNamed(node, parent.id.name);
          return (variable?.references ?? []).some(
            (reference: { identifier: Node }) =>
              reference.identifier !== parent.id && shown(reference.identifier, hops + 1),
          );
        }
        default:
          return false;
      }
    };
    return {
      MemberExpression(raw) {
        const node = raw as unknown as Node;
        if (!isAccountText(node) || !shown(node)) return;
        context.report({
          node: raw,
          message:
            "This shows an account's email or login in full, also in screenshots and shared screens. Pass it through maskedAccountText, or show it in RedactedSensitiveText.",
        });
      },
    };
  },
});
