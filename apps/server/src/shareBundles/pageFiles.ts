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
import * as NodeTimersPromises from "node:timers/promises";
import type { ShareBundleEntry } from "@specweave-studio/contracts";
import postcss, { type AtRule } from "postcss";
import valueParser from "postcss-value-parser";
import { pageScript } from "./pageScript.ts";
import { tags, type Attribute } from "./pageTags.ts";
import type { BlobReader } from "./ZipWriter.ts";

export const PAGE_LIMITS = {
  /** A larger page is served as stored. */
  html: 32 * 1024 ** 2,
  /** CSS read for one answer, imports included. */
  css: 2 * 1024 ** 2,
  /** Bytes of images and fonts put into one answer. */
  inlined: 32 * 1024 ** 2,
  /** Addresses looked up for one answer. */
  addresses: 20_000,
  /** Tags and their attributes. */
  tags: 1_000_000,
  edits: 50_000,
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

/** Characters that end nothing: no attribute, string, `url()` or element. */
const plain = (url: string) =>
  url.replace(
    /[^\w.~!$+,;:@/?%=&#-]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"),
  );

/** `embedded`: imported CSS goes into a page, not into a sheet of its own. */
function makeContext(source: PageSource, embedded: boolean) {
  const left = {
    css: PAGE_LIMITS.css,
    inlined: PAGE_LIMITS.inlined,
    addresses: PAGE_LIMITS.addresses,
  };
  const checked = new Map<string, Promise<boolean>>();
  const intact = (entry: Entry) => {
    if (!checked.has(entry.sha256)) checked.set(entry.sha256, source.intact(entry));
    return checked.get(entry.sha256)!;
  };
  const mark = NodeCrypto.randomBytes(16).toString("hex");
  const used: Entry[] = [];
  const own = (ref: string, from: string) => {
    // `#id` names a part of the page itself, wherever the text stands.
    if (/^data:/i.test(ref) || left.addresses-- <= 0) return null;
    if (!ref || ref[0] === "#" || ref.length > 8192) return null;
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
    if (entry.size > left.inlined || !(await intact(entry))) return null;
    left.inlined -= entry.size;
    return `data:${entry.contentType};base64,${mark}${(used.push(entry) - 1).toString(36)}.${plain(url.hash)}`;
  };
  const marked = new RegExp(mark + "([0-9a-z]+)\\.");
  const pieces = (text: string): Piece[] =>
    text
      .split(marked)
      .map((part, i) => (i % 2 ? used[Number.parseInt(part, 36)]! : Buffer.from(part)));
  return { source, embedded, left, own, inline, pieces };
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
  const refs: Array<{ start: number; end: number; ref: string }> = [];
  valueParser(text).walk((node) => {
    if (node.type !== "function") return;
    const add = ({ sourceIndex: start, sourceEndIndex: end }: valueParser.Node, ref: string) =>
      refs.push({ start, end, ref: cssText(ref) });
    if (node.value.toLowerCase() === "url") {
      const [child, more] = node.nodes;
      if (!node.unclosed && !more && (child?.type === "string" || child?.type === "word"))
        add(node, child.value);
      return false;
    }
    if (/^(?:-webkit-)?image-set$/i.test(node.value))
      for (const child of node.nodes)
        if (child.type === "string" && !child.unclosed) add(child, child.value);
  });
  let out = "";
  let done = 0;
  // A set is met before the addresses inside it.
  for (const { start, end, ref } of refs.sort((a, b) => a.start - b.start)) {
    if (start < done) continue;
    const next =
      (await context.inline(ref, from)) ?? (moved ? context.own(ref, from)?.url.href : undefined);
    if (next === undefined) continue;
    // No quotes: `plain` leaves nothing that needs them.
    out += text.slice(done, start) + `url(${next.startsWith("data:") ? next : plain(next)})`;
    done = end;
  }
  return out + text.slice(done);
}

/**
 * CSS from another file, fit to stand in a style element of a page: no `<` starts an end
 * tag. It also ends no comment, though pageOf puts it only where there can be none.
 */
const contained = (text: string) =>
  text.replace(
    /\/\*[\s\S]*?(?:\*\/|$)|"[^"\\]*(?:\\[\s\S][^"\\]*)*"?|'[^'\\]*(?:\\[\s\S][^'\\]*)*'?|<(?=[a-z/!?])|(?:--!?|\]\])>/gi,
    (part) => {
      if (part === "<") return "< ";
      if (/^[-\]]/.test(part)) return part.slice(0, -1) + " >";
      if (part[0] === "/") return "/**/";
      return part.replace(/\\[\s\S]|[<>]/g, (c) =>
        c.endsWith("<") ? "\\3c " : c.endsWith(">") ? "\\3e " : c,
      );
    },
  );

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
  const written = async (start: number, end?: number) => {
    const part = await addresses(text.slice(start, end), from, context, moved);
    return moved && context.embedded ? contained(part) : part;
  };
  try {
    if (!moved && !/@import/i.test(text)) return await written(0);
    // Browsers take an import only before other rules, so the text can move to its place.
    // Text that leaves something open is refused here: it would swallow what follows it.
    let out = "";
    let done = 0;
    let head = true;
    for (const node of postcss.parse(text).nodes) {
      if (node.type === "comment") continue;
      const name = node.type === "atrule" ? node.name.toLowerCase() : "";
      const start = node.source!.start!.offset;
      const end = node.source!.end!.offset;
      if (name === "charset" && moved) {
        out += await written(done, start);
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
      // An empty sheet costs a file read too.
      const cost = Math.max(entry.size, 1024);
      if (cost > context.left.css) continue;
      context.left.css -= cost;
      const sheet = (await context.source.read(entry)).toString().replace(/^\ufeff/, "");
      const body = await styles(sheet, entry.path, context, [...stack, from]);
      const open = context.embedded ? contained(wanted!.open) : wanted!.open;
      out += (await written(done, start)) + open + "\n" + body + "\n" + wanted!.close;
      done = end;
    }
    return out + (await written(done));
  } catch {
    return moved ? "" : text;
  }
}

/** The candidates of a `srcset`. An address may hold commas, but not end in one. */
function* candidates(value: string) {
  let address = true;
  for (let word of value.split(/[\t\n\f\r ]+/)) {
    if (!address) {
      const comma = word.indexOf(",");
      if (comma < 0) continue;
      word = word.slice(comma + 1);
    }
    let start = 0;
    let end = word.length;
    while (word[start] === ",") start++;
    while (end > start && word[end - 1] === ",") end--;
    address = start === word.length || end < word.length;
    if (end > start) yield word.slice(start, end);
  }
}

type Edit = { start: number; end: number; text: string };
/** Keep the quotes the page has, or its lack of them. */
const replaced = ({ from, end, quote }: Attribute, value: string): Edit => {
  const text = value.replace(quote ? /[&"'<>]/g : /[&"'<>`\s]/g, (c) => `&#${c.charCodeAt(0)};`);
  return { start: from, end, text: quote + text + quote };
};

/** A mark that makes a browser read UTF-16, whatever the headers say. This reads UTF-8. */
const utf16 = (bytes: Buffer) => /^(?:\xff\xfe|\xfe\xff)/.test(bytes.toString("latin1", 0, 2));

/** Null means: serve the stored bytes. */
export async function pageOf(
  bytes: Buffer,
  path: string,
  source: PageSource,
  /** Give scripts the helper: they are on and the bundle holds files a page can load. */
  helper: boolean,
): Promise<Piece[] | null> {
  if (utf16(bytes)) return null;
  const context = makeContext(source, true);
  const html = bytes.toString("latin1");
  const edits: Edit[] = [];
  const own = (ref: string | undefined) => ref !== undefined && !!context.own(ref, path);
  const ownSet = (value: string | undefined) => {
    if (value && context.left.addresses > 0)
      for (const ref of candidates(value)) if (own(ref)) return true;
    return false;
  };
  const ask = (at: number) => edits.push({ start: at, end: at, text: " crossorigin" });
  let top = html.startsWith("\xef\xbb\xbf") ? 3 : 0;
  let leading = true;
  let scripts = false;
  let count = 0;
  let rested = performance.now();
  // Whether `<style>` surely starts a style element whose content is only text. Inside SVG
  // or MathML it is markup, and a select or frameset drops the tag and reads on. Where
  // those end depends on the whole tree, so from the first of them on, nothing is imported.
  let sure = true;
  // Inside a picture, and inside a video or sound that names its files in <source>.
  let picture = { open: false, own: false };
  let player: number | null = null;
  for (const tag of tags(html, helper)) {
    count += 1 + tag.attributes.length;
    if (count > PAGE_LIMITS.tags || edits.length > PAGE_LIMITS.edits) break;
    if (performance.now() - rested > 20) {
      await NodeTimersPromises.setImmediate();
      rested = performance.now();
    }
    const { name, attributes } = tag;
    if (leading) {
      leading =
        !html.slice(top, tag.start).trim() &&
        (tag.kind === "other" || (tag.kind === "start" && (name === "html" || name === "head")));
      if (leading) top = tag.end;
    }
    if (tag.kind !== "start") {
      if (name === "picture") picture = { open: false, own: false };
      if (name === "video" || name === "audio") player = null;
      continue;
    }
    sure &&= !/^(?:svg|math|select|frameset)$/.test(name);
    const attribute = (key: string) => attributes.find((a) => a.name === key);
    scripts ||= name === "script" || attributes.some((a) => a.name.startsWith("on"));
    const src = attribute("src")?.value;
    const hrefName = name === "image" && !attribute("href") ? "xlink:href" : "href";
    const href = attribute(hrefName)?.value;
    const asks = !!attribute("crossorigin");
    let loads = false;
    if (name === "picture") picture = { open: true, own: helper };
    else if (name === "source") {
      if (picture.open) picture.own ||= ownSet(attribute("srcset")?.value);
      if (player !== null && own(src)) {
        ask(player);
        player = null;
      }
    } else if (name === "img")
      loads = picture.own || own(src) || ownSet(attribute("srcset")?.value);
    else if (name === "video" || name === "audio") {
      // A script may name the file later.
      loads = src === undefined ? helper : own(src);
      player = src === undefined && !helper && !asks ? tag.after : null;
    } else if (name === "script") loads = own(src);
    else if (name === "link") loads = own(href);
    if (loads && !asks) ask(tag.after);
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
    if (data) edits.push(replaced(image, data));
    else if (name === "image" && !asks && own(href)) ask(tag.after);
    const style = attribute("style");
    if (style && style.value.length <= context.left.css) {
      context.left.css -= style.value.length;
      const text = await addresses(style.value, path, context, false).catch(() => style.value);
      if (text !== style.value) edits.push(replaced(style, text));
    }
    if (name === "style" && tag.textEnd !== undefined) {
      const text = bytes.subarray(tag.end, tag.textEnd).toString();
      if (text.length <= context.left.css) {
        context.left.css -= text.length;
        const next = sure
          ? await styles(text, path, context, [])
          : await addresses(text, path, context, false).catch(() => text);
        if (next !== text) edits.push({ start: tag.end, end: tag.textEnd, text: next });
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
  if (utf16(bytes)) return null;
  const context = makeContext(source, false);
  context.left.css -= bytes.length;
  const text = bytes.toString().replace(/^\ufeff/, "");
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

async function* bytesOf(pieces: readonly Piece[], read: BlobReader) {
  for (const piece of pieces) {
    if (!("sha256" in piece)) {
      yield piece;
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

/** In even chunks: a page can come in many small pieces or in one large one. */
export async function* sendPieces(pieces: readonly Piece[], read: BlobReader) {
  const size = 64 * 1024;
  let held: Uint8Array[] = [];
  let length = 0;
  for await (let bytes of bytesOf(pieces, read))
    while (bytes.length) {
      const part = bytes.subarray(0, size - length);
      held.push(part);
      length += part.length;
      bytes = bytes.subarray(part.length);
      if (length < size) continue;
      yield Buffer.concat(held);
      held = [];
      length = 0;
    }
  if (length) yield Buffer.concat(held);
}
