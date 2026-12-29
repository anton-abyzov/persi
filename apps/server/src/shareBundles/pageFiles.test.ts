import { expect, it, vi } from "@effect/vitest";
import postcss from "postcss";
import { bundleType } from "./bundleTypes.ts";
import {
  lengthOf,
  PAGE_LIMITS,
  pageOf,
  sendPieces,
  stylesOf,
  type PageSource,
} from "./pageFiles.ts";

const prefix = "https://example.org/s/token/f/";
type Files = Record<string, string | Buffer>;
const mark = " crossorigin";
const data = (type: string, text: string) =>
  `data:${type};base64,${Buffer.from(text).toString("base64")}`;
function bundle(files: Files, scripts = true) {
  const reads: string[] = [];
  const broken = new Set<string>();
  const bytes = (path: string) => Buffer.from(files[path] as string);
  const source: PageSource = {
    prefix,
    find: (path) => {
      const type = bundleType(path, scripts, "view");
      return Object.hasOwn(files, path) && type.allowed
        ? { path, size: bytes(path).length, sha256: path, contentType: type.contentType }
        : undefined;
    },
    intact: async (entry) => !broken.has(entry.path),
    read: async (entry) => {
      reads.push(entry.path);
      return bytes(entry.path);
    },
  };
  const text = async (pieces: Awaited<ReturnType<typeof pageOf>>) => {
    if (!pieces) return null;
    // One byte at a time: base64 has to survive any chunk boundary.
    const sent = await Array.fromAsync(
      sendPieces(pieces, async function* (path) {
        reads.push(path);
        for (const byte of bytes(path)) yield Buffer.of(byte);
      }),
    );
    const whole = Buffer.concat(sent);
    expect(lengthOf(pieces)).toBe(whole.length);
    return whole.toString();
  };
  return {
    reads,
    broken,
    source,
    page: async (html: string, helper = false, path = "index.html") =>
      text(await pageOf(Buffer.from(html), path, source, helper)),
    css: async (css: string, path = "a.css") =>
      text(await stylesOf(Buffer.from(css), path, source)),
  };
}

it("asks with CORS for the page's own files and leaves the rest of the page alone", async () => {
  const { page } = bundle({
    "a.png": "p",
    "é.png": "e",
    "a.js": "",
    "a.css": "",
    "v.mp4": "",
    "sub/b.png": "b",
  });
  for (const [html, expected] of [
    ["<img src=a.png>", `<img${mark} src=a.png>`],
    ["<p>é<IMG SRC='é.png'/>é", `<p>é<IMG${mark} SRC='é.png'/>é`],
    ["<img srcset='x.png 1x, a.png 2x'>", `<img${mark} srcset='x.png 1x, a.png 2x'>`],
    [
      "<picture><source srcset=a.png><img></picture>",
      `<picture><source srcset=a.png><img${mark}></picture>`,
    ],
    ["<script src=a.js></script>", `<script${mark} src=a.js></script>`],
    ["<video><source src=v.mp4></video>", `<video${mark}><source src=v.mp4></video>`],
    // The hash of a sheet that changes on the way would block it.
    [
      '<link rel=stylesheet integrity="sha256-x" href=a.css>',
      `<link${mark} rel=stylesheet  href=a.css>`,
    ],
    ["<img src=sub/b.png?v=1#x>", `<img${mark} src=sub/b.png?v=1#x>`],
  ] as const)
    expect(await page(html), html).toBe(expected);
  // Null is the stored bytes: other addresses, and markup that only looks like a tag.
  for (const html of [
    "<img src=https://other.example/a.png>",
    "<img src=//other.example/s/token/f/a.png>",
    "<img src=/a.png><img src=../../a.png><img src=missing.png><img src=sub%2Fb.png>",
    `<img src="${data("image/png", "p")}">`,
    "<img crossorigin src=a.png>",
    "<!-- <img src=a.png> --><textarea><img src=a.png></textarea>",
    "<script>const t = '<img src=a.png>'</script><style>/* <img src=a.png> */</style>",
    "a < b <3 <img src='a.png",
  ])
    expect(await page(html), html).toBeNull();
});

it("carries images and fonts that cannot be asked for with CORS", async () => {
  const { page, css, reads } = bundle({
    "a.png": "pixels",
    "f.woff2": "font",
    "x.svg": "<svg/>",
    "a.html": "h",
  });
  const png = data("image/png", "pixels");
  expect(await page("<video poster=a.png src=https://x.example/v></video>")).toBe(
    `<video poster=${png} src=https://x.example/v></video>`,
  );
  expect(await page("<svg><title/><image xlink:href=a.png /></svg>")).toBe(
    `<svg><title/><image xlink:href=${png} /></svg>`,
  );
  expect(await page("<input type=image src=a.png>")).toBe(`<input type=image src=${png}>`);
  expect(await page(`<p style="color:red;background:url('a.png')">`)).toBe(
    `<p style="color:red;background:url(${png})">`,
  );
  expect(await page("<style>p{background:url(a.png)}</style>")).toBe(
    `<style>p{background:url(${png})}</style>`,
  );
  expect(await css("@font-face{src:url(f.woff2) format('woff2')}b{mask:url(x.svg#m)}")).toBe(
    `@font-face{src:url(${data("font/woff2", "font")}) format('woff2')}b{mask:url(${data("image/svg+xml", "<svg/>")}#m)}`,
  );
  expect(await css("a{background:image-set('a.png' 1x, url(https://x.example/a.png) 2x)}")).toBe(
    `a{background:image-set(url(${png}) 1x, url(https://x.example/a.png) 2x)}`,
  );
  // Addresses in and around a set, each once and in place.
  expect(await css("a{b:image-set(url(a.png) 1x, 'a.png' 2x),url(a.png)}")).toBe(
    `a{b:image-set(url(${png}) 1x, url(${png}) 2x),url(${png})}`,
  );
  expect(await css("a{b:image-set(image-set(url(a.png), 'x'), 'a.png')}")).toBe(
    `a{b:image-set(image-set(url(${png}), 'x'), url(${png}))}`,
  );
  expect(await page("<svg><style>a{b:url(a.png)}</style></svg>")).toBe(
    `<svg><style>a{b:url(${png})}</style></svg>`,
  );
  reads.length = 0;
  // Nothing but an image or a font, and nothing from outside the bundle.
  expect(
    await css(
      "a{b:url(a.html);c:url(https://x.example/a.png);d:url(../../a.png);e:url(file:///a.png)}",
    ),
  ).toBeNull();
  expect(reads).toEqual([]);
});

it("puts imported sheets in place with their conditions and their own addresses", async () => {
  const { css, page } = bundle({
    "a.png": "root",
    "css/b.css": '@charset "utf-8";@import "c.css";b{background:url(../a.png)}',
    "css/c.css": "c{background:url(big.html);cursor:url(../a.html)}",
    "css/big.html": "",
    "a.html": "",
    "end.css": "x{color:red}</style><script>alert(1)</script>",
    "loop.css": '@import "loop2.css";l{}',
    "loop2.css": '@import "loop.css";m{}',
    "open.css": "o{color:red",
  });
  expect(await css('@import url("css/b.css") layer(x) supports(display:grid) print;a{}')).toBe(
    `@media print{@supports (display:grid){@layer x{\n\nc{background:url(${prefix}css/big.html);cursor:url(${prefix}a.html)}\nb{background:url(${data("image/png", "root")})}\n}}}a{}`,
  );
  expect(await css('@import "https://x.example/b.css";a{}')).toBeNull();
  expect(await css('a{}@import "css/b.css";')).toBeNull();
  expect(await css('@import "loop.css";a{}', "main.css")).toContain("m{}");
  expect(await css('@import "loop.css";a{}', "loop.css")).toBeNull();
  // Text that ends early must not swallow the rules after it.
  expect(await css('@import "open.css";a{color:blue}')).toBe("\n\na{color:blue}");
  const html = await page('<style>@import "end.css";</style><p>');
  expect(html!.match(/<\/style>/g)).toHaveLength(1);
  expect(html!.endsWith("</style><p>")).toBe(true);
});

it("applies the rules of a direct request to what it carries, and its limits", async () => {
  const files: Files = { "a.png": "pixels", "a.js": "x", "b.bin": "secret", "b.css": "b{}" };
  const off = bundle(files, false);
  expect(await off.page("<script src=a.js></script><img src=b.bin>")).toBeNull();
  off.broken.add("a.png");
  expect(await off.css("a{background:url(a.png)}")).toBeNull();
  const big = bundle({
    "big.png": Buffer.alloc(PAGE_LIMITS.inlined - 3),
    "a.png": "pixels",
    "big.css": Buffer.alloc(PAGE_LIMITS.css, 32),
  });
  const pieces = await stylesOf(
    Buffer.from("a{b:url(big.png);c:url(a.png);d:url(big.png)}"),
    "a.css",
    big.source,
  );
  expect(pieces!.filter((p) => "sha256" in p)).toHaveLength(1);
  expect(await big.css('@import "big.css";a{}')).toBeNull();
  // An import that doubles at every level stops at the budget for CSS.
  const chain: Files = {};
  for (let i = 0; i < 40; i++)
    chain[i + ".css"] = `@import "${i + 1}.css";@import "${i + 1}.css";a{--x:${"x".repeat(20000)}}`;
  const doubled = bundle(chain);
  await doubled.css('@import "0.css";');
  expect(doubled.reads.length).toBeLessThan(150);
});

it("sends even chunks, whatever the pieces", async () => {
  const { source } = bundle({ "a.png": Buffer.alloc(100_000, 65) });
  const pieces = (await pageOf(
    Buffer.from("<img src=a.png>".repeat(10_000) + "<image href=a.png>" + "x".repeat(200_000)),
    "index.html",
    source,
    false,
  ))!;
  const sizes: number[] = [];
  for await (const chunk of sendPieces(pieces, async function* () {
    yield Buffer.alloc(100_000, 65);
  }))
    sizes.push(chunk.length);
  expect(sizes.slice(0, -1).every((size) => size === 64 * 1024)).toBe(true);
  expect(sizes.reduce((a, b) => a + b)).toBe(lengthOf(pieces));
});

it("adds the helper once, first, and only where scripts can use it", async () => {
  const { page } = bundle({ "a.png": "p" });
  expect(await page("<p>no script", true)).toBeNull();
  expect(await page("<script>1</script>")).toBeNull();
  for (const [head, rest] of [
    ["<!doctype html><!-- c --><html lang=en><head>", "<script>1</script>"],
    ["<!doctype html>", "<p onclick=x()>"],
    ["", "text<script>1</script>"],
  ] as const) {
    const html = (await page(head + rest, true))!;
    expect(html.startsWith(head + "<script>(() => {")).toBe(true);
    expect(html.endsWith("</script>" + rest)).toBe(true);
    expect(html.match(/const own = location/g)).toHaveLength(1);
  }
});

// Quadratic work on any of these would run into the test timeout.
it("gets through hostile markup", async () => {
  const { page, css } = bundle({ "a.png": "p" });
  for (const part of ["<", "<!--", "<a ", '<a b="', "<style>", "<a =", "</", "<svg><title/>"])
    await page(part.repeat(200_000), true);
  for (const part of ["url(", "(", "@import ", "a{", "\\", "url(a.png)"])
    await css(part.repeat(50_000));
});

it("keeps the page's structure, whatever an imported sheet or an address holds", async () => {
  const evil = "/* </svg></style><p id=x> --> <script>1</script> */";
  const { page, css } = bundle({
    "a.png": "p",
    "a.html": "",
    "evil.css": `${evil}a{content:"</style><p>-->\\<b";width:calc(1px)}@media (1px<width){b{}}`,
    "query.css": "a{b:url('a.html?\\\\\\')c{}');color:red}",
  });
  for (const [before, after] of [
    ["<style>", "</style>"],
    ["<table><tr><td><title><svg></title><!-- <select> --><style>", "</style>"],
  ]) {
    const html = (await page(before + '@import "evil.css";' + after))!;
    const inner = html.slice(before!.length, -after!.length);
    expect(html.startsWith(before!) && html.endsWith(after!)).toBe(true);
    expect(inner).not.toMatch(/<[a-z/!?]|--!?>|]]>/i);
    expect(inner).toContain('content:"\\3c /style\\3e \\3c p\\3e --\\3e \\3c b"');
    expect(inner).toContain("(1px< width)");
  }
  // Where a browser may read the content as markup, or ignore the tag, nothing is imported.
  for (const before of [
    "<svg>",
    "<math>",
    "<select>",
    "<frameset>",
    "<svg a=1/>",
    "<svg><desc></svg>",
    "<svg></svg><p>",
    "<svg><font color=red>",
    "<math><annotation-xml>",
  ])
    for (const text of ["", "/* <? */", "/* <!-- */", "<![CDATA["])
      expect(await page(`${before}<style>${text}@import "evil.css";</style>`), before).toBeNull();
  // A browser reads this comment on to the arrow, so nothing in it is a style element.
  expect(await page('<!--!><style>@import "evil.css";</style>-->')).toBeNull();
  expect(await page("<!--><img src=a.png>--><!---><img src=a.png>")).toBe(
    "<!--><img crossorigin src=a.png>--><!---><img crossorigin src=a.png>",
  );
  // A backslash, quote or bracket in an address cannot end the string it came from.
  const png = data("image/png", "p");
  expect(await css(String.raw`p{b:url("a.png#\\");c:d}q{content:")}p{e:f}/*"}`)).toBe(
    String.raw`p{b:url(${png}#%5C);c:d}q{content:")}p{e:f}/*"}`,
  );
  expect(await css(`p{b:url("a.png#');x(")}`)).toBe(`p{b:url(${png}#%27%29;x%28)}`);
  expect(await css('@import "query.css";')).toMatch(/url\([^\s"'()\\]*\);color:red/);
  // Nor can it start a comment.
  expect(await css(`p{b:url("a.png#/*")}`)).toBe(`p{b:url(${png}#/%2A)}`);
  // The same edit is harmless where the page has only text.
  expect(await page(`<p style='b:url("a.png#&apos;")'>`)).toBe(`<p style='b:url(${png}#%27)'>`);
  expect(await page("<img/src=a.png>")).toBe("<img crossorigin/src=a.png>");
});

it("leaves UTF-16 files as they are", async () => {
  const { source } = bundle({ "a.png": "p", "a.css": "a{}" });
  const text = '<img src=a.png><style>@import "a.css";</style>';
  const little = Buffer.from("\ufeff" + text, "utf16le");
  for (const bytes of [little, Buffer.from(little).swap16()])
    for (const file of [bytes, Buffer.concat([bytes.subarray(0, 2), Buffer.from(text)])]) {
      expect(await pageOf(file, "index.html", source, true)).toBeNull();
      expect(await stylesOf(file, "b.css", source)).toBeNull();
    }
});

it("reads markup the way a browser does", async () => {
  const { page, css } = bundle({
    "a.png": "p",
    "photo,1.png": "p",
    "v.mp4": "",
    "leaf.css": '@charset "utf-8";a{b:url(#part)}',
  });
  const img = "<img src=a.png>";
  const marked = "<img crossorigin src=a.png>";
  for (const [html, expected] of [
    // The first end tag closes the inner script only.
    [`<script>"<!-- <script>";"</script>";"${img}"/* --> */</script>${img}`, null],
    [`<math><title/>${img}</math>${img}`, `<math><title/>${marked}</math>${marked}`],
    [`<svg><title>x</title></svg>${img}`, `<svg><title>x</title></svg>${marked}`],
    [`<svg><foreignObject><style/>${img}</style></foreignObject></svg>`, "same"],
    [`<svg>${img}<style/>${img}</style>`, `<svg>${marked}<style/>${img}</style>`],
    [`<svg><![CDATA[>${img}]]></svg>`, "same"],
    ["<img srcset='photo,1.png 1x'>", "<img crossorigin srcset='photo,1.png 1x'>"],
    [
      "<img srcset='https://x.example/b 1x,a.png 2x'>",
      "<img crossorigin srcset='https://x.example/b 1x,a.png 2x'>",
    ],
    [
      "<img srcset='https://x.example/b, a.png'>",
      "<img crossorigin srcset='https://x.example/b, a.png'>",
    ],
    // Media from elsewhere keeps its own way to ask.
    ["<video><source src=blob:x></video><picture><img></picture>", "same"],
    ["<video></video><source src=v.mp4>", "same"],
  ] as const) {
    const result = await page(html);
    if (expected === "same") expect(result, html).toBeNull();
    else if (expected) expect(result, html).toBe(expected);
    else expect(result, html).toBe(html.slice(0, -img.length) + marked);
  }
  // A browser with scripts on reads no markup here, so there is no script to help.
  expect(await page(`<noscript><p onclick=x()>${img}</noscript>`, true)).toBeNull();
  expect(await page(`<noscript>${img}</noscript>`)).toBe(`<noscript>${marked}</noscript>`);
  const bom = (await page("\ufeff<script>1</script>", true))!;
  expect(bom.startsWith("\ufeff<script>(() => {")).toBe(true);
  // The character set rule of a sheet has no place in the middle of another.
  expect(await css('\ufeff@import "leaf.css" screen;b{}')).toBe(
    "@media screen{\na{b:url(#part)}\n}b{}",
  );
});

it("charges every file, address and level, however small", async () => {
  const files: Files = { "z.css": "", "z.png": "" };
  for (let i = 0; i < 300; i++) files[`c${i}.css`] = `@import "c${i + 1}.css";`;
  files["c300.css"] = "a{b:c}".repeat(20_000);
  const { css, page, reads, source } = bundle(files);
  await css('@import "z.css";'.repeat(20_000));
  expect(reads.length).toBeLessThanOrEqual(PAGE_LIMITS.css / 1024);
  reads.length = 0;
  // Each sheet is read and parsed once, however deep it lies.
  const parse = vi.spyOn(postcss, "parse");
  expect(await css('@import "c0.css";')).toContain("a{b:c}a{b:c}");
  expect(parse.mock.calls.length).toBe(302);
  parse.mockRestore();
  const intact = vi.spyOn(source, "intact");
  const html = (await page(`<p style="${"b:url(z.png);".repeat(30_000)}">`))!;
  expect(intact).toHaveBeenCalledTimes(1);
  expect(html.split("url(data:").length - 1).toBeLessThanOrEqual(PAGE_LIMITS.addresses);
  // A style attribute counts as CSS, and takes no import.
  expect(await page(`<p style="${" ".repeat(PAGE_LIMITS.css)}b:url(z.png)">`)).toBeNull();
  expect(await page(`<p style='@import "c300.css"'>`)).toBeNull();
  const media = await pageOf(Buffer.from("<audio>".repeat(200_000)), "i.html", source, true);
  expect(media!.length).toBeLessThan(3 * PAGE_LIMITS.edits);
  // Without its limits, either of these holds the server for seconds.
  expect(await page(`<p ${"a=1 ".repeat(1001)}><img src=z.png>`)).toBeNull();
  expect(await page(`<img srcset="${"a, ".repeat(400_000)}z.png">`)).toBeNull();
});
