// Reads the tags of a stored page. A browser builds a tree while it reads; this does
// not, so it can take a tag for one where the browser sees text. What pageFiles.ts
// writes into a page is therefore harmless in either place.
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

export interface Attribute {
  name: string;
  /** Decoded when read, and empty past 1 MiB: no address or style here is that long. */
  readonly value: string;
  start: number;
  /** Where the value starts, its quote included. */
  from: number;
  end: number;
  quote: string;
}
export interface Tag {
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
const rawText = new Set(
  "script style textarea title xmp iframe noembed noframes noscript".split(" "),
);
// HTML inside SVG or MathML starts in these, and these end SVG or MathML.
const inside = new Set("foreignobject desc title mi mo mn ms mtext annotation-xml".split(" "));
const outside = new Set(
  "b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var".split(
    " ",
  ),
);

/** A script may hold a comment that holds a script: only the outer end tag counts. */
function scriptEnd(html: string, at: number) {
  const part = /<!--|-->|<\/?script(?=[\t\n\f\r />])/gi;
  part.lastIndex = at;
  let depth = 0;
  for (let match = part.exec(html); match; match = part.exec(html)) {
    const text = match[0].toLowerCase();
    if (text === "-->") depth = 0;
    else if (text === "<!--") {
      depth ||= 1;
      // `<!-->` is a whole comment.
      part.lastIndex -= 2;
    } else if (text === "<script") depth &&= 2;
    else if (depth === 2) depth = 1;
    else return match.index;
  }
  return html.length;
}

/** The tags of a page, by byte offset: `html` is the file read as Latin-1. */
export function* tags(html: string, scripts: boolean): Generator<Tag> {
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
  const open: string[] = [];
  const foreign = () => open.at(-1) === "svg" || open.at(-1) === "math";
  for (let at = html.indexOf("<"); at >= 0; at = html.indexOf("<", at)) {
    const start = at;
    const plain = { start, name: "", after: start, attributes: [] };
    if (html.startsWith("<!--", at)) {
      const short = /<!--(?:-?>)/y;
      const close = /--!?>/g;
      short.lastIndex = at;
      close.lastIndex = at + 4;
      if (short.test(html)) at = short.lastIndex;
      else if (close.test(html)) at = close.lastIndex;
      else return;
      yield { ...plain, kind: "other", end: at };
      continue;
    }
    const closing = html[at + 1] === "/";
    if (!/[a-z]/i.test(html[at + (closing ? 2 : 1)] ?? "")) {
      if (!/[!?/]/.test(html[at + 1] ?? "")) {
        at++;
        continue;
      }
      const data = foreign() && html.startsWith("<![CDATA[", at);
      const end = html.indexOf(data ? "]]>" : ">", at);
      if (end < 0) return;
      at = end + (data ? 3 : 1);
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
      // No page has this many. The rest is served as stored.
      if (attributes.length >= 1000) return;
      const first = at;
      const [, key, equals] = take(attribute, at);
      at = attribute.lastIndex;
      const from = at;
      let value: [number, number] = [at, at];
      let quote = "";
      if (equals) {
        if (html[at] === '"' || html[at] === "'") {
          quote = html[at]!;
          const end = html.indexOf(quote, at + 1);
          if (end < 0) return;
          value = [at + 1, end];
          at = end + 1;
        } else {
          take(bare, at);
          value = [at, bare.lastIndex];
          at = bare.lastIndex;
        }
      }
      attributes.push({
        name: key!.toLowerCase(),
        get value() {
          return value[1] - value[0] > 1024 ** 2 ? "" : unescape(text(...value));
        },
        start: first,
        from,
        end: at,
        quote,
      });
    }
    // The slash of `<svg a=1/>` belongs to the value.
    const empty = html[at - 1] === "/" && (attributes.at(-1)?.end ?? after) < at;
    at++;
    const tag: Tag = { name, kind: closing ? "end" : "start", start, after, end: at, attributes };
    if (closing) {
      if (name === "svg" || name === "math" || inside.has(name)) {
        const index = open.lastIndexOf(name);
        if (index >= 0) open.length = index;
      }
      yield tag;
      continue;
    }
    const has = (names: string) => attributes.some((a) => names.split(" ").includes(a.name));
    if (outside.has(name) || (name === "font" && has("color face size")))
      while (foreign()) open.pop();
    const within = foreign();
    if (!within && name === "plaintext") return;
    if (!within && rawText.has(name) && (name !== "noscript" || scripts)) {
      if (name === "script") at = scriptEnd(html, at);
      else {
        const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "gi");
        close.lastIndex = at;
        at = close.exec(html)?.index ?? html.length;
      }
      tag.textEnd = at;
    } else if (within && !empty && name === "style") {
      // Its content is markup like any other. Only what comes before that is plain text.
      const next = html.indexOf("<", at);
      tag.textEnd = next < 0 ? html.length : next;
    }
    const holds =
      name === "svg" ||
      (within
        ? name === "annotation-xml"
          ? attributes.some(
              (a) =>
                a.name === "encoding" && /^(?:text\/html|application\/xhtml\+xml)$/i.test(a.value),
            )
          : inside.has(name)
        : name === "math");
    if (holds && !empty && open.length < 64) open.push(name);
    yield tag;
  }
}
