// @effect-diagnostics nodeBuiltinImport:off -- a random marker and the bytes of stored files.
// A shared page has an opaque origin, so to the browser its own files come from
// another origin, and `Cross-Origin-Resource-Policy: same-origin` blocks every
// plain request for them. Every answer carries that header. A page therefore has
// to ask for its files with CORS, which the policy does not touch, or carry them.
// This turns stored HTML and CSS into that form while serving it. The stored bytes,
// the zip and the signature stay as they are. Nothing here grants access: a file
// that is missed is blocked, and what is put into a page passes the same checks as
// a request for it.
import * as NodeCrypto from "node:crypto";
import type { ShareBundleEntry } from "@specweave-studio/contracts";
import postcss, { type AtRule } from "postcss";
import valueParser from "postcss-value-parser";
import { pageScript } from "./pageScript.ts";
import type { BlobReader } from "./ZipWriter.ts";

export const PAGE_LIMITS = {
  /** A larger page is served as stored. */
  html: 32 * 1024 ** 2,
  /** CSS read for one answer, imports included. */
  css: 2 * 1024 ** 2,
  /** Bytes of images and fonts put into one answer. */
  inlined: 32 * 1024 ** 2,
};
type Entry = Pick<ShareBundleEntry, "path" | "size" | "sha256">;
/** Literal bytes, or a stored file to send as base64. */
type Piece = Uint8Array | Entry;
export interface PageSource {
  /** The absolute address of the bundle's files, ending in a slash. */
  prefix: string;
  /** The entry a direct request for this path would be answered with, or undefined. */
  find: (path: string) => (Entry & { contentType: string }) | undefined;
  /** Whether the stored file is still whole. */
  intact: (entry: Entry) => Promise<boolean>;
  read: (entry: Entry) => Promise<Buffer>;
}
export const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

function makeContext(source: PageSource) {
  const left = { css: PAGE_LIMITS.css, inlined: PAGE_LIMITS.inlined };
  const mark = NodeCrypto.randomBytes(16).toString("hex");
  const used: Entry[] = [];
  const own = (ref: string, from: string) => {
    let url: URL;
    let path: string;
    try {
      url = new URL(ref, source.prefix + encodePath(from));
      if (!url.href.startsWith(source.prefix)) return null;
      const raw = (url.origin + url.pathname).slice(source.prefix.length);
      if (/%2f|%5c/i.test(raw)) return null;
      path = decodeURIComponent(raw);
    } catch {
      return null;
    }
    const entry = source.find(path);
    return entry && { entry, url };
  };
  /** An image or font of this bundle as a data URL. The bytes follow when it is sent. */
  const inline = async (ref: string, from: string) => {
    const found = own(ref, from);
    if (!found || !/^(?:image|font)\//.test(found.entry.contentType)) return null;
    const { entry, url } = found;
    if (entry.size > left.inlined || !(await source.intact(entry))) return null;
    left.inlined -= entry.size;
    return `data:${entry.contentType};base64,${mark}${(used.push(entry) - 1).toString(36)}.${url.hash}`;
  };
  const pieces = (text: string): Piece[] =>
    text
      .split(new RegExp(mark + "([0-9a-z]+)\\."))
      .map((part, i) => (i % 2 ? used[Number.parseInt(part, 36)]! : Buffer.from(part)));
  return { source, left, own, inline, pieces };
}
type Context = ReturnType<typeof makeContext>;

const cssText = (value: string) =>
  value.replace(
    /\\(?:([0-9a-f]{1,6})[ \t\r\n\f]?|([^\r\n\f]))/gi,
    (_, hex: string, char: string) => {
      if (!hex) return char;
      const code = Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
    },
  );

/** Put images and fonts in. `moved` text left its file, so its other addresses become absolute. */
async function addresses(text: string, from: string, context: Context, moved: boolean) {
  if (!/url\(|image-set\(/i.test(text)) return text;
  const parsed = valueParser(text);
  const refs: Array<valueParser.StringNode | valueParser.WordNode> = [];
  parsed.walk((node) => {
    if (node.type !== "function") return;
    const set = /^(?:-webkit-)?image-set$/i.test(node.value);
    if (!set && node.value.toLowerCase() !== "url") return;
    for (const child of node.nodes)
      if (child.type === "string" || (!set && child.type === "word")) refs.push(child);
    if (!set) return false;
  });
  let changed = false;
  for (const node of refs) {
    const ref = cssText(node.value);
    const found = context.own(ref, from);
    const next = (await context.inline(ref, from)) ?? (moved && found ? found.url.href : null);
    if (next === null) continue;
    Object.assign(node, { type: "string", quote: '"', value: next, unclosed: false });
    changed = true;
  }
  return changed ? parsed.toString() : text;
}

function importOf(rule: AtRule) {
  const nodes = valueParser(rule.params).nodes.filter((n) => n.type !== "comment");
  const first = nodes.find((n) => n.type !== "space");
  if (!first) return null;
  const target =
    first.type === "function" && first.value.toLowerCase() === "url" ? first.nodes[0] : first;
  if (
    !target ||
    (target !== first ? !/^(?:string|word)$/.test(target.type) : first.type !== "string")
  )
    return null;
  let open = "";
  let close = "";
  const rest = nodes.slice(nodes.indexOf(first) + 1);
  const next = () => {
    while (rest[0]?.type === "space") rest.shift();
    return rest[0];
  };
  let node = next();
  if (node?.type === "word" && node.value.toLowerCase() === "layer") {
    open = "@layer{";
    close = "}";
    rest.shift();
  } else if (node?.type === "function" && node.value.toLowerCase() === "layer") {
    open = `@layer ${valueParser.stringify(node.nodes)}{`;
    close = "}";
    rest.shift();
  }
  node = next();
  if (node?.type === "function" && node.value.toLowerCase() === "supports") {
    open = `@supports (${valueParser.stringify(node.nodes)}){` + open;
    close += "}";
    rest.shift();
  }
  const media = valueParser.stringify(rest).trim();
  if (media) {
    open = `@media ${media}{` + open;
    close += "}";
  }
  return { ref: cssText(target.value), open, close };
}

async function styles(
  text: string,
  from: string,
  context: Context,
  stack: string[],
): Promise<string> {
  const moved = stack.length > 0;
  try {
    if (!/@import/i.test(text)) return await addresses(text, from, context, moved);
    // Browsers take an import only before other rules, so the text can move to its place.
    let out = "";
    let done = 0;
    let head = true;
    for (const node of postcss.parse(text).nodes) {
      if (node.type === "comment") continue;
      const name = node.type === "atrule" ? node.name.toLowerCase() : "";
      const start = node.source!.start!.offset;
      const end = node.source!.end!.offset;
      if (name === "charset" && moved) {
        out += await addresses(text.slice(done, start), from, context, moved);
        done = end;
        continue;
      }
      if (name !== "import") {
        if (name !== "charset" && !(name === "layer" && !(node as AtRule).nodes)) head = false;
        continue;
      }
      const wanted = head ? importOf(node as AtRule) : null;
      const entry = wanted && context.own(wanted.ref, from)?.entry;
      if (
        !entry?.contentType.startsWith("text/css") ||
        entry.path === from ||
        stack.includes(entry.path)
      )
        continue;
      if (entry.size > context.left.css) continue;
      context.left.css -= entry.size;
      const sheet = (await context.source.read(entry)).toString().replace(/^\ufeff/, "");
      const body = await styles(sheet, entry.path, context, [...stack, from]);
      out += (await addresses(text.slice(done, start), from, context, moved)) + wanted!.open;
      // A sheet that ends early would otherwise swallow what follows.
      out += closed(body) + wanted!.close;
      done = end;
    }
    return out + (await addresses(text.slice(done), from, context, moved));
  } catch {
    // Text no parser takes is served as it is.
    return text;
  }
}
/** A browser closes what a file leaves open at its end. Do the same before more text follows. */
function closed(text: string) {
  try {
    postcss.parse(text);
    return text + "\n";
  } catch {
    return "";
  }
}

const space = "[\\t\\n\\f\\r ]";
const named: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
const unescape = (value: string) =>
  value.replace(
    /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));?/gi,
    (whole, hex?: string, decimal?: string, name?: string) => {
      if (name) return named[name.toLowerCase()]!;
      const code = Number.parseInt(hex ?? decimal!, hex ? 16 : 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    },
  );
const quoted = (value: string) => `"${value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"`;

interface Attribute {
  name: string;
  value: string;
  start: number;
  end: number;
}
interface Tag {
  name: string;
  kind: "start" | "end" | "other";
  start: number;
  /** Just after the tag's name. */
  after: number;
  end: number;
  attributes: Attribute[];
  /** The end of the text of an element whose content is no markup. */
  textEnd?: number;
}
const rawText = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
]);

/** The tags of a page, by byte offset: `html` is the file read as Latin-1. */
function* tags(html: string): Generator<Tag> {
  const word = new RegExp("[^\\t\\n\\f\\r />]+", "y");
  const gap = new RegExp("[\\t\\n\\f\\r /]*", "y");
  const attribute = new RegExp(`(=?[^\\t\\n\\f\\r />=]*)(?:${space}*(=)${space}*)?`, "y");
  const bare = new RegExp("[^\\t\\n\\f\\r >]*", "y");
  const take = (pattern: RegExp, at: number) => {
    pattern.lastIndex = at;
    return pattern.exec(html)!;
  };
  const text = (start: number, end: number) =>
    Buffer.from(html.slice(start, end), "latin1").toString();
  let foreign = 0;
  for (let at = html.indexOf("<"); at >= 0; at = html.indexOf("<", at)) {
    const start = at;
    const plain = { start, name: "", after: start, attributes: [] };
    if (html.startsWith("<!--", at)) {
      const close = /--!?>/g;
      close.lastIndex = at + 2;
      if (!close.exec(html)) return;
      at = close.lastIndex;
      yield { ...plain, kind: "other", end: at };
      continue;
    }
    const closing = html[at + 1] === "/";
    if (!/[a-z]/i.test(html[at + (closing ? 2 : 1)] ?? "")) {
      if (!/[!?/]/.test(html[at + 1] ?? "")) {
        at++;
        continue;
      }
      const end = html.indexOf(">", at);
      if (end < 0) return;
      at = end + 1;
      yield { ...plain, kind: "other", end: at };
      continue;
    }
    const name = take(word, at + (closing ? 2 : 1))[0].toLowerCase();
    at = word.lastIndex;
    const after = at;
    const attributes: Attribute[] = [];
    for (;;) {
      take(gap, at);
      at = gap.lastIndex;
      if (at >= html.length) return;
      if (html[at] === ">") break;
      const from = at;
      const [, key, equals] = take(attribute, at);
      at = attribute.lastIndex;
      let value = "";
      if (equals) {
        const quote = html[at];
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, at + 1);
          if (end < 0) return;
          value = text(at + 1, end);
          at = end + 1;
        } else {
          value = text(at, at + take(bare, at)[0].length);
          at = bare.lastIndex;
        }
      }
      attributes.push({ name: key!.toLowerCase(), value: unescape(value), start: from, end: at });
    }
    const empty = html[at - 1] === "/";
    at++;
    const tag: Tag = { name, kind: closing ? "end" : "start", start, after, end: at, attributes };
    if (name === "svg") foreign = Math.max(0, foreign + (closing ? -1 : empty ? 0 : 1));
    if (!closing && name === "plaintext") return;
    if (!closing && rawText.has(name) && !(foreign && empty)) {
      const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "gi");
      close.lastIndex = at;
      at = close.exec(html)?.index ?? html.length;
      tag.textEnd = at;
    }
    yield tag;
  }
}

type Edit = { start: number; end: number; text: string };

/** Null means: serve the stored bytes. */
export async function pageOf(
  bytes: Buffer,
  path: string,
  source: PageSource,
  /** Give scripts the helper: they are on and the bundle holds files a page can load. */
  helper: boolean,
): Promise<Piece[] | null> {
  const context = makeContext(source);
  const html = bytes.toString("latin1");
  const edits: Edit[] = [];
  const own = (ref: string | undefined) => ref !== undefined && !!context.own(ref, path);
  let top = 0;
  let leading = true;
  let scripts = false;
  let picture = false;
  for (const tag of tags(html)) {
    const { name, attributes } = tag;
    if (leading) {
      leading =
        !html
          .slice(top, tag.start)
          .replace(/^\xef\xbb\xbf/, "")
          .trim() &&
        (tag.kind === "other" || (tag.kind === "start" && (name === "html" || name === "head")));
      if (leading) top = tag.end;
    }
    if (tag.kind !== "start") {
      if (name === "picture") picture = false;
      continue;
    }
    if (name === "picture") picture = true;
    const attribute = (key: string) => attributes.find((a) => a.name === key);
    scripts ||= name === "script" || attributes.some((a) => a.name.startsWith("on"));
    const src = attribute("src")?.value;
    const hrefName = name === "image" && !attribute("href") ? "xlink:href" : "href";
    const href = attribute(hrefName)?.value;
    const loads =
      name === "img"
        ? picture ||
          own(src) ||
          !!attribute("srcset")
            ?.value.split(/[\s,]+/)
            .some(own)
        : name === "video" || name === "audio"
          ? src === undefined || own(src)
          : name === "script"
            ? own(src)
            : name === "link" && own(href);
    if (loads && !attribute("crossorigin"))
      edits.push({ start: tag.after, end: tag.after, text: ' crossorigin="anonymous"' });
    // A style sheet may change on the way, so its hash would no longer match.
    const integrity = attribute("integrity");
    if (loads && name === "link" && integrity)
      edits.push({ start: integrity.start, end: integrity.end, text: "" });
    // These have no way to ask with CORS in every browser.
    const picked =
      name === "video"
        ? "poster"
        : name === "input" && attribute("type")?.value.toLowerCase() === "image"
          ? "src"
          : name === "image"
            ? hrefName
            : "background";
    const image = attribute(picked);
    const data = image && (await context.inline(image.value.trim(), path));
    if (data) edits.push({ start: image.start, end: image.end, text: `${picked}=${quoted(data)}` });
    else if (name === "image" && own(href) && !attribute("crossorigin"))
      edits.push({ start: tag.after, end: tag.after, text: ' crossorigin="anonymous"' });
    const style = attribute("style");
    if (style) {
      const text = await styles(style.value, path, context, []);
      if (text !== style.value)
        edits.push({ start: style.start, end: style.end, text: `style=${quoted(text)}` });
    }
    if (name === "style" && tag.textEnd !== undefined) {
      const text = bytes.subarray(tag.end, tag.textEnd).toString();
      if (text.length <= context.left.css) {
        context.left.css -= text.length;
        const next = await styles(text, path, context, []);
        if (next !== text)
          // Imported text may name the end of the element it now sits in.
          edits.push({
            start: tag.end,
            end: tag.textEnd,
            text: next.replace(/<\/(?=style)/gi, "<\\/"),
          });
      }
    }
  }
  if (helper && scripts)
    edits.push({ start: top, end: top, text: `<script>${pageScript}</script>` });
  if (!edits.length) return null;
  const out: Piece[] = [];
  let done = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
    out.push(bytes.subarray(done, edit.start), ...context.pieces(edit.text));
    done = edit.end;
  }
  out.push(bytes.subarray(done));
  return out;
}

/** Null means: serve the stored bytes. */
export async function stylesOf(bytes: Buffer, path: string, source: PageSource) {
  const context = makeContext(source);
  context.left.css -= bytes.length;
  const text = bytes.toString();
  const next = await styles(text, path, context, []);
  return next === text ? null : context.pieces(next);
}

/** The page a video or sound opens in. A browser's own player page asks without CORS. */
export function playerOf(url: string, contentType: string): Piece[] {
  const kind = contentType.startsWith("audio/") ? "audio" : "video";
  return [
    Buffer.from(
      `<!doctype html><meta charset="utf-8"><style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#000}video{max-width:100%;max-height:100%}</style><${kind} controls autoplay crossorigin="anonymous" src="${url.replaceAll("&", "&amp;").replaceAll('"', "%22")}"></${kind}>`,
    ),
  ];
}

export const lengthOf = (pieces: readonly Piece[]) =>
  pieces.reduce((n, p) => n + ("sha256" in p ? 4 * Math.ceil(p.size / 3) : p.length), 0);

export async function* sendPieces(pieces: readonly Piece[], read: BlobReader) {
  for (const piece of pieces) {
    if (!("sha256" in piece)) {
      if (piece.length) yield piece;
      continue;
    }
    let rest: Uint8Array = new Uint8Array(0);
    let size = 0;
    for await (const chunk of read(piece.sha256, 0, piece.size, piece.size)) {
      size += chunk.length;
      const bytes = Buffer.concat([rest, chunk]);
      const whole = bytes.length - (bytes.length % 3);
      rest = bytes.subarray(whole);
      if (whole) yield Buffer.from(bytes.toString("base64", 0, whole));
    }
    if (size !== piece.size) throw new Error("Incomplete bundle file.");
    if (rest.length) yield Buffer.from(Buffer.from(rest).toString("base64"));
  }
}
