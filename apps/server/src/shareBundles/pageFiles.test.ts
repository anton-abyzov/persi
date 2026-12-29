import { expect, it } from "@effect/vitest";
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
const mark = ' crossorigin="anonymous"';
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
    `<video poster="${png}" src=https://x.example/v></video>`,
  );
  expect(await page("<svg><title/><image xlink:href=a.png /></svg>")).toBe(
    `<svg><title/><image xlink:href="${png}" /></svg>`,
  );
  expect(await page("<input type=image src=a.png>")).toBe(`<input type=image src="${png}">`);
  expect(await page(`<p style="color:red;background:url('a.png')">`)).toBe(
    `<p style="color:red;background:url(&quot;${png}&quot;)">`,
  );
  expect(await page("<style>p{background:url(a.png)}</style>")).toBe(
    `<style>p{background:url("${png}")}</style>`,
  );
  expect(await css("@font-face{src:url(f.woff2) format('woff2')}b{mask:url(x.svg#m)}")).toBe(
    `@font-face{src:url("${data("font/woff2", "font")}") format('woff2')}b{mask:url("${data("image/svg+xml", "<svg/>")}#m")}`,
  );
  expect(await css("a{background:image-set('a.png' 1x, url(https://x.example/a.png) 2x)}")).toBe(
    `a{background:image-set("${png}" 1x, url(https://x.example/a.png) 2x)}`,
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
    `@media print{@supports (display:grid){@layer x{c{background:url("${prefix}css/big.html");cursor:url("${prefix}a.html")}\nb{background:url("${data("image/png", "root")}")}\n}}}a{}`,
  );
  expect(await css('@import "https://x.example/b.css";a{}')).toBeNull();
  expect(await css('a{}@import "css/b.css";')).toBeNull();
  expect(await css('@import "loop.css";a{}', "main.css")).toContain("m{}");
  expect(await css('@import "loop.css";a{}', "loop.css")).toBeNull();
  // Text that ends early must not swallow the rules after it.
  expect(await css('@import "open.css";a{color:blue}')).toBe("a{color:blue}");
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
