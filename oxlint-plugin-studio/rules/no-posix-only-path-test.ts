import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const ABSOLUTE_MESSAGE =
  "This absolute path test misses Windows paths (a drive such as C:\\ or a share such as \\\\host), so they are read as relative. Use isAbsoluteHostPath or isWindowsAbsolutePath, or node:path isAbsolute for the host's own files.";
const PATHNAME_MESSAGE =
  "The pathname of a file URL is not a file path: Windows gets /C:/ and spaces stay encoded. Use fileURLToPath from node:url.";
const PARENT_MESSAGE =
  "Cutting a path at its last forward slash finds nothing in a Windows path. Cut at the later of the last / and the last \\, or use a shared path helper.";

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

const plain = (node: unknown): any => Option.getOrUndefined(unwrapExpression(node));
const nameOf = (node: unknown) => Option.getOrUndefined(getPropertyName(node));

/** `x` of `x.<method>("/")`. */
const slashCall = (node: unknown, method: string): any => {
  const call = plain(node);
  if (call?.type !== "CallExpression" || call.arguments.length !== 1) return undefined;
  const callee = plain(call.callee);
  if (callee?.type !== "MemberExpression" || nameOf(callee.property) !== method) return undefined;
  return plain(call.arguments[0])?.value === "/" ? callee.object : undefined;
};

const DRIVE = /\[(?:a-zA-Z|A-Za-z|a-z|A-Z)\]:/u;
const driveTest = (node: unknown) => {
  const call = plain(node);
  if (call?.type !== "CallExpression") return false;
  const callee = plain(call.callee);
  const pattern = callee?.type === "MemberExpression" ? plain(callee.object)?.regex?.pattern : "";
  return typeof pattern === "string" && DRIVE.test(pattern);
};

// Source text that shows the code knows about a share: "\\\\" or a leading [\\/] class.
const SHARE =
  /["'`]\\\\\\\\|\^\(?(?:\?:)?(?:\[\\\\\/\]|\[\/\\\\\]|\\\\\\\\)|isUncPath|replaceAll\(["']\\\\["']/u;
// `macBundle.ts`, `MacPermissionHelper.ts`: only macOS paths. `Machine*.ts` is not one of them.
const MAC_ONLY_FILE = /\/(?:mac|[^/]*Mac)(?:OS|os)?[A-Z.][^/]*$/u;
// Server paths cut at a slash are mostly repository paths, which Git always spells with slashes.
const HOST_SIDE = /(?:^|\/)apps\/server\//u;

/** Reports path tests that hold for POSIX paths only, in code that reads paths of any machine. */
export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Read paths of Windows hosts as paths too." },
  },
  create(context) {
    const file = context.filename.replaceAll("\\", "/");
    if (MAC_ONLY_FILE.test(file)) return {};
    const text = (node: any): string => context.sourceCode.getText(node);
    /** The nearest function, or the whole file for a module constant. */
    const around = (node: any): string => {
      let at = node.parent;
      while (at && !FUNCTIONS.has(at.type)) at = at.parent;
      return at ? text(at) : text(context.sourceCode.ast);
    };
    /** `${root}/${value}` or `join(root, value)`. */
    const joins = (node: any, value: string) => {
      const inner = plain(node);
      if (inner?.type === "TemplateLiteral") {
        return inner.expressions.some(
          (item: any, index: number) => index > 0 && text(item) === value,
        );
      }
      return (
        inner?.type === "CallExpression" &&
        /(?:join|resolve)/iu.test(text(inner.callee)) &&
        inner.arguments.slice(1).some((item: any) => text(item) === value)
      );
    };
    return {
      // path.startsWith("/") ? path : `${root}/${path}`
      ConditionalExpression(node: any) {
        let test = plain(node.test);
        let joined = node.alternate;
        if (test?.type === "UnaryExpression" && test.operator === "!") {
          test = plain(test.argument);
          joined = node.consequent;
        }
        const value = slashCall(test, "startsWith");
        if (value !== undefined && joins(joined, text(value))) {
          context.report({ node, message: ABSOLUTE_MESSAGE });
        }
      },
      // path.startsWith("/") || /^[A-Z]:/.test(path)
      LogicalExpression(node: any) {
        if (node.operator !== "||") return;
        const pair =
          (slashCall(node.left, "startsWith") && driveTest(node.right)) ||
          (slashCall(node.right, "startsWith") && driveTest(node.left));
        if (pair && !SHARE.test(around(node))) context.report({ node, message: ABSOLUTE_MESSAGE });
      },
      // new URL("file:///C:/x").pathname
      MemberExpression(node: any) {
        if (nameOf(node.property) !== "pathname") return;
        const url = plain(node.object);
        if (url?.type !== "NewExpression" || nameOf(url.callee) !== "URL") return;
        const ownFile = /import\.meta\.url/u.test(text(url));
        const code = around(node);
        const fileUrl = url.arguments.length === 1 && /file:/u.test(code) && !/https?:/u.test(code);
        if (ownFile || fileUrl) {
          context.report({ node, message: PATHNAME_MESSAGE });
        }
      },
      // path.slice(0, path.lastIndexOf("/"))
      CallExpression(node: any) {
        if (HOST_SIDE.test(file)) return;
        const value = slashCall(node, "lastIndexOf");
        if (value === undefined) return;
        const read = plain(value);
        const name = nameOf(read?.type === "MemberExpression" ? read.property : read);
        if (name === undefined || !/^(?:path|\w*[a-z]Path)$/u.test(name)) return;
        if (/relative|url|route/iu.test(name)) return;
        if (!/\\\\/u.test(around(node))) context.report({ node, message: PARENT_MESSAGE });
      },
    };
  },
});
