import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName } from "../utils.ts";

type Node = { type: string; parent: Node; [key: string]: any };

const NO_FOLLOW = /no_?follow/iu;
// lstat sees a link or a pipe before the open; comparing inodes sees one after it.
const CHECKED = /\blstat|\bisSymbolicLink\b|\brealpath|\.ino\b/iu;
// A new file cannot be a link or a pipe, and a folder is not read.
const CREATES = /\bO_(?:CREAT|DIRECTORY|EXCL)\b/u;

/**
 * An open that asks not to follow links expects a path someone else controls. The flag alone
 * does not do it: Windows has none, and without O_NONBLOCK a named pipe holds the open forever.
 */
export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "O_NOFOLLOW needs an lstat for Windows and O_NONBLOCK for named pipes." },
  },
  create(context) {
    /** The flags as written, with the constants of this file they name. */
    const flagsText = (flags: Node): string => {
      const own = context.sourceCode.getText(flags as never);
      let scope: any = context.sourceCode.getScope(flags as never);
      const named = new Set(own.match(/\b[A-Za-z_$][\w$]*/gu) ?? []);
      const texts = [own];
      for (; scope; scope = scope.upper) {
        for (const name of named) {
          const init = scope.set.get(name)?.defs[0]?.node?.init;
          if (init) texts.push(context.sourceCode.getText(init));
        }
      }
      return texts.join("\n");
    };
    return {
      CallExpression(node) {
        const callee = node.callee as unknown as Node;
        const name = Option.getOrUndefined(
          getPropertyName(callee.type === "MemberExpression" ? callee.property : callee),
        );
        const flags = node.arguments[1] as unknown as Node | undefined;
        if ((name !== "open" && name !== "openSync") || flags === undefined) return;
        const text = flagsText(flags);
        if (!NO_FOLLOW.test(text) || CREATES.test(text)) return;
        let outer = node as unknown as Node;
        for (let at: Node | undefined = outer.parent; at; at = at.parent) {
          if (/Function/u.test(at.type)) outer = at;
        }
        if (CHECKED.test(context.sourceCode.getText(outer as never))) return;
        context.report({
          node,
          message:
            "Windows has no O_NOFOLLOW, so this open follows a link there. Refuse one with lstat first, then check that the opened file is the one lstat saw.",
        });
        if (!/NONBLOCK/iu.test(text)) {
          context.report({
            node,
            message:
              "A named pipe at this path holds the open forever, before any isFile check runs. Add O_NONBLOCK to the flags.",
          });
        }
      },
    };
  },
});
