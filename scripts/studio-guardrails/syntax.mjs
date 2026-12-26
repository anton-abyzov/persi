// What a finding is about: the declarations around it and the call it belongs to, read from the
// syntax tree, so layout, comments and quote style never matter and a string is never code.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

// vite-plus brings its own parser; the TypeScript package no longer has one.
const vitePlus = NodeModule.createRequire(import.meta.url).resolve("vite-plus/package.json");
const vite = NodeModule.createRequire(vitePlus).resolve("vite");
const { parseSync } = await import(NodeURL.pathToFileURL(vite).href);

const isNode = (value) => typeof value?.type === "string";
const children = (node) =>
  Object.values(node).flatMap((value) =>
    Array.isArray(value) ? value.filter(isNode) : isNode(value) ? [value] : [],
  );
const isFunction = (node) => /Function/u.test(node.type) && node.body !== undefined;
const isCall = (node) => node.type === "CallExpression" || node.type === "NewExpression";
const nameOf = (node) =>
  node?.type === "Identifier" || node?.type === "PrivateIdentifier"
    ? node.name
    : node?.type === "Literal"
      ? String(node.value)
      : undefined;
/** The name a node gives to what is inside it. */
const declared = (node) => {
  if (node.type === "VariableDeclarator" || /^(?:Function|Class)/u.test(node.type)) {
    return nameOf(node.id);
  }
  if (/^(?:Property|MethodDefinition|PropertyDefinition|AccessorProperty)$/u.test(node.type)) {
    return nameOf(node.key);
  }
  if (node.type === "AssignmentExpression") return nameOf(node.left.property ?? node.left);
  return undefined;
};

// Types and brackets around an expression, which change nothing when it runs.
const WRAPPER =
  /^(?:ParenthesizedExpression|TS(?:As|Satisfies|NonNull|Instantiation)Expression|TSTypeAssertion)$/u;
const NOT_CODE = new Set([
  ...["start", "end", "range", "loc", "raw", "decorators"],
  ...["typeAnnotation", "typeArguments", "typeParameters", "returnType"],
]);
/** A node without places, comments, quote style and types. Nested functions only leave a mark. */
const shape = (node, top = true) => {
  if (Array.isArray(node)) return node.map((item) => shape(item, false));
  if (typeof node === "bigint") return `${node}n`;
  if (node === null || typeof node !== "object") return node;
  if (WRAPPER.test(node.type)) return shape(node.expression, top);
  if (node.type === "Literal") return [node.regex ?? null, node.bigint ?? node.value];
  if (!top && isNode(node) && isFunction(node)) return "function";
  return Object.entries(node)
    .filter(([key]) => !NOT_CODE.has(key))
    .map(([key, value]) => [key, shape(value, false)]);
};
const digest = (value) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20);

/** What stands for a finding on a bare name or text: the call it is part of, or the nearest whole. */
const subject = (path) => {
  const own = path.at(-1);
  if (!/^(?:Identifier|Literal|TemplateLiteral|MemberExpression)$/u.test(own.type)) return own;
  const near = path.slice(path.findLastIndex(isFunction) + 1);
  return (
    near.findLast(isCall) ??
    near.findLast((node) =>
      /^(?:ObjectExpression|JSXAttribute|JSXExpressionContainer|VariableDeclarator|\w+Statement)$/u.test(
        node.type,
      ),
    ) ??
    own
  );
};

const NESTED = " > ";
/** `{ scopes, at(start, end) }` of a source file, or undefined when it does not parse. */
export const syntaxOf = (file, text) => {
  const { program, errors } = parseSync(file, text);
  if (errors.length > 0) return undefined;
  const scopes = new Set();
  const walk = (node, outer) => {
    const name = declared(node);
    const chain = name === undefined ? outer : [...outer, name];
    if (name !== undefined) scopes.add(chain.join(NESTED));
    for (const child of children(node)) walk(child, chain);
  };
  walk(program, []);
  return {
    scopes,
    at: (start, end) => {
      const path = [program];
      for (;;) {
        const inner = children(path.at(-1)).find((node) => node.start <= start && node.end >= end);
        if (!inner) break;
        path.push(inner);
      }
      return {
        symbol: path
          .map(declared)
          .filter((name) => name !== undefined)
          .join(NESTED),
        text: digest(shape(subject(path))),
      };
    },
  };
};

// Swift and Kotlin have no parser here: indentation gives the nesting of their declarations.
const NATIVE =
  /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:[a-z]+(?:\([a-z]+\))?\s+)*?((?:func|fun|var|let|val|enum|init|struct|class|extension|object|interface|actor|protocol)\b[^({=:]*)/u;
/** The nested declarations around each line of a Swift or Kotlin file. */
export const nativeScopes = (text) => {
  let open = [];
  return text.split("\n").map((line) => {
    const indent = line.search(/\S/u);
    if (indent < 0) return open.map((item) => item.name).join(NESTED);
    // A closing bracket still belongs to what it closes.
    if (!/^\s*[)\]}]/u.test(line)) open = open.filter((item) => item.indent < indent);
    const name = NATIVE.exec(line)?.[1].trim();
    if (name) open = [...open.filter((item) => item.indent < indent), { indent, name }];
    return open.map((item) => item.name).join(NESTED);
  });
};
