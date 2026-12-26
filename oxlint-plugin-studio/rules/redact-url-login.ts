import { defineRule } from "@oxlint/plugins";

type Node = { type: string; parent: Node; [key: string]: any };

// `://`, then a run that stops at "@", then "@": the login part of an address.
const LOGIN_STOPS_AT_FIRST_AT = /:\\?\/\\?\/.*\[\^[^\]]*@[^\]]*\][+*]\??@/u;
// "?" or "#", then everything up to a space: the query of an address inside free text.
const CUTS_QUERY_IN_TEXT = /(?:\[(?:\?#|#\?|\?)\]|\\\?)(?:\\S|\[\^[^\]]*\\s[^\]]*\])[+*]/u;
const HANDLES_LOGIN = /@|redact|scrub|sanitiz|mask|withoutRemoteUrlLogin/iu;

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Text that hides an address's query must hide its login too." },
  },
  create(context) {
    /** The outermost function around `node`, so a helper chain is read whole. */
    const functionText = (node: Node): string => {
      let found: Node | undefined;
      for (let at: Node | undefined = node.parent; at; at = at.parent) {
        if (/Function/u.test(at.type)) {
          found = at;
          break;
        }
      }
      return context.sourceCode.getText((found ?? node.parent) as never);
    };
    return {
      CallExpression(node) {
        const callee = node.callee as unknown as Node;
        if (callee.type !== "MemberExpression" || !/^replace(?:All)?$/u.test(callee.property.name))
          return;
        const pattern = (node.arguments[0] as unknown as Node | undefined)?.regex?.pattern;
        if (typeof pattern !== "string") return;
        if (LOGIN_STOPS_AT_FIRST_AT.test(pattern)) {
          context.report({
            node: node.arguments[0]!,
            message:
              'This pattern stops at the first "@", so the rest of a password that contains "@" stays visible. Match up to the last "@" before the host: `[^/\\s]+@`.',
          });
        } else if (
          CUTS_QUERY_IN_TEXT.test(pattern) &&
          !HANDLES_LOGIN.test(functionText(node as unknown as Node))
        ) {
          context.report({
            node: node.arguments[0]!,
            message:
              "This hides the query of an address but leaves a login in it (`https://user:token@host`) visible. Remove the part before the last `@` as well, or use the redactor this area already has.",
          });
        }
      },
    };
  },
});
