// Renders a synthetic shared page in Chromium, Firefox and WebKit, headless, through
// the server's own bundle route code, and checks that every answer carries
// Cross-Origin-Resource-Policy: same-origin while the page still loads its files.
//
//   node apps/web/tests/shareBundles/runFiles.mjs [report folder]
//
// Needs ffmpeg and the three Playwright browsers. PLAYWRIGHT_CORE names another
// playwright-core folder when the installed browsers belong to another version.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

const server = NodePath.resolve(import.meta.dirname, "../../../server");
const req = NodeModule.createRequire(NodePath.join(server, "package.json"));
const load = (name) => import(NodePath.join(server, "src/shareBundles", name + ".ts"));
const Effect = await import(req.resolve("effect/Effect"));
const { HttpServerRequest, HttpServerResponse } = await import(req.resolve("effect/http"));
const { serveBundle, parseResource } = await load("BundleViewHttp");
const { shareBundleRootHash } = await load("BundleStore");
const { canonicalBlobStore } = await load("ZipWriter");
const playwright = req(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const temp = await NodeFSP.realpath(
  await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "persi-files-")),
);
const report = NodePath.resolve(process.argv[2] ?? NodePath.join(NodeOS.tmpdir(), "persi-files"));

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture</title>
<link rel="stylesheet" href="css/main.css"><style>@import "css/inline.css"; #inside{background:url(img/inside.png)}</style></head><body>
<p id="sheet">sheet</p><p id="imported">imported</p><p id="inline">inline import</p><p id="inside">inside</p>
<p id="attribute" style="background:url('img/attribute.png')">attribute</p>
<img id="image" src="img/image.png"><picture><source srcset="img/set.png 1x"><img id="set"></picture>
<svg width="9" height="9"><image id="svg" href="img/svg.png" width="9" height="9"/></svg><input id="input" type="image" src="img/input.png">
<video id="mp4" src="v.mp4" poster="img/poster.png" muted preload="auto"></video>
<video id="webm" muted preload="auto"><source src="v.webm"></video><audio id="mp3" src="a.mp3" preload="auto"></audio>
<div id="made"></div><p id="painted">painted</p>
<script src="a.js"></script><script type="module" src="m.mjs"></script></body></html>`;
const files = {
  "index.html": page,
  "css/main.css": `@import "import.css";
@font-face{font-family:Fixture;src:url(../f.ttf)}
#sheet{color:rgb(1,2,3);font-family:Fixture;background:url(../img/sheet.png)}`,
  "css/import.css": "#imported{color:rgb(1,2,3);background:url(../img/imported.png)}",
  "css/inline.css": "#inline{color:rgb(1,2,3)}",
  "css/late.css": "#made{color:rgb(1,2,3)}",
  "a.js": `window.ran = { script: true };
const image = new Image(); image.onload = () => { ran.newImage = true; }; image.src = "img/new.png";
const link = document.createElement("link"); link.rel = "stylesheet"; link.href = "css/late.css"; document.head.append(link);
const late = document.createElement("script"); late.setAttribute("src", "late.js"); document.head.append(late);
made.innerHTML = '<img id="html" src="img/html.png"><video id="late" muted preload="auto" src="v2.webm"></video>';
painted.style.backgroundImage = 'url("img/painted.png")';
fetch("css/main.css").then((r) => r.text()).then((t) => { ran.stored = t.startsWith('@import "import.css"'); });`,
  "late.js": "ran.late = true;",
  "m.mjs": 'import { ok } from "./n.mjs"; ran.module = ok;',
  "n.mjs": "export const ok = true;",
};
for (const name of "image set svg input poster inside attribute sheet imported new html painted".split(
  " ",
))
  files["img/" + name + ".png"] = png;

async function bundle() {
  const make = (...args) =>
    NodeChildProcess.execFileSync("ffmpeg", ["-loglevel", "error", "-y", ...args], {
      stdio: "pipe",
    });
  const at = (name) => NodePath.join(temp, name);
  const tone = ["-f", "lavfi", "-i", "sine=duration=3"];
  const picture = ["-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=3"];
  make(...picture, ...tone, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", at("v.mp4"));
  make(...picture, "-c:v", "libvpx", at("v.webm"));
  make(...tone, at("a.mp3"));
  for (const name of ["v.mp4", "v.webm", "a.mp3"]) files[name] = await NodeFSP.readFile(at(name));
  files["v2.webm"] = files["v.webm"];
  files["f.ttf"] = font();
  const root = NodePath.join(temp, "bundles-root");
  const id = "a".repeat(32);
  await NodeFSP.mkdir(NodePath.join(root, "bundles", id), { recursive: true });
  const lookup = (hash) => NodePath.join(root, "blobs", hash.slice(0, 2), hash);
  const entries = [];
  for (const [path, content] of Object.entries(files)) {
    const bytes = Buffer.from(content);
    const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    await NodeFSP.mkdir(NodePath.dirname(lookup(sha256)), { recursive: true });
    await NodeFSP.writeFile(lookup(sha256), bytes);
    entries.push({ path, type: "file", size: bytes.length, sha256, crc32: "0", role: "original" });
  }
  const manifest = { id, version: 1, title: "Fixture", startPage: "index.html", entries };
  manifest.rootHash = shareBundleRootHash(entries);
  return { manifest, blobs: await canonicalBlobStore(root, lookup) };
}
/** A TrueType font with one empty glyph: enough for a browser to accept it. */
function font() {
  const u16 = (...v) => Buffer.concat(v.map((n) => Buffer.of((n >> 8) & 255, n & 255)));
  const u32 = (...v) => u16(...v.flatMap((n) => [n >>> 16, n & 65535]));
  const label = Buffer.from("Fixture", "utf16le").swap16();
  const names = [1, 2, 3, 4, 6];
  const tables = {
    "OS/2": Buffer.concat([
      u16(4, 500, 400, 5, 0, ...Array(11).fill(100)),
      Buffer.alloc(26),
      u16(64, 32, 32, 800, 65336, 0, 800, 200),
      u32(1, 0),
      u16(500, 700, 0, 32, 0),
    ]),
    cmap: Buffer.concat([
      u16(0, 1, 3, 1),
      u32(12),
      u16(4, 32, 0, 4, 4, 1, 0, 32, 65535, 0, 32, 65535, 65504, 1, 0, 0),
    ]),
    glyf: Buffer.alloc(4),
    head: Buffer.concat([
      u32(65536, 65536, 0, 0x5f0f3cf5),
      u16(0, 1000),
      Buffer.alloc(16),
      u16(0, 0, 0, 0, 0, 8, 2, 0, 0),
    ]),
    hhea: u16(1, 0, 800, 65336, 0, 500, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1),
    hmtx: u16(500, 0),
    loca: u16(0, 0),
    maxp: Buffer.concat([u32(65536), u16(1), Buffer.alloc(26)]),
    name: Buffer.concat([
      u16(0, names.length, 6 + 12 * names.length),
      ...names.map((n) => u16(3, 1, 0x409, n, label.length, 0)),
      label,
    ]),
    post: Buffer.concat([u32(0x30000), Buffer.alloc(28)]),
  };
  const sum = (b) => {
    const padded = Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
    let total = 0;
    for (let i = 0; i < padded.length; i += 4) total = (total + padded.readUInt32BE(i)) >>> 0;
    return total;
  };
  const rows = [];
  const bodies = [];
  let offset = 12 + 16 * Object.keys(tables).length;
  for (const [tag, body] of Object.entries(tables)) {
    rows.push(Buffer.from(tag), u32(sum(body), offset, body.length));
    bodies.push(body, Buffer.alloc((4 - (body.length % 4)) % 4));
    offset += body.length + ((4 - (body.length % 4)) % 4);
  }
  return Buffer.concat([u32(65536), u16(10, 128, 3, 32), ...rows, ...bodies]);
}

async function check(name, { manifest, blobs }, scripts, start) {
  const seen = [];
  const web = NodeHttp.createServer(async (request, response) => {
    const site = "http://" + request.headers.host;
    const resource = parseResource(request.url.split("?")[0].replace(/^\/w\//, ""), "");
    if (!resource) return response.writeHead(404).end();
    const answer = HttpServerResponse.toWeb(
      await Effect.runPromise(
        serveBundle(
          HttpServerRequest.fromWeb(
            new Request(site + request.url, { method: request.method, headers: request.headers }),
          ),
          blobs,
          resource.route === "wrapper" ? { ...manifest, startPage: start } : manifest,
          {
            wrapper: site + "/w",
            files: site + "/w",
            origin: scripts ? "own" : "received",
            runScripts: scripts,
            permission: "copy",
          },
          resource,
        ).pipe(Effect.provideService(Scope, scope)),
      ),
    );
    seen.push({
      resource: request.url,
      dest: request.headers["sec-fetch-dest"],
      mode: request.headers["sec-fetch-mode"],
      status: answer.status,
      policy: answer.headers.get("cross-origin-resource-policy"),
    });
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    try {
      for await (const chunk of answer.body ?? []) response.write(chunk);
    } catch {
      return response.destroy();
    }
    response.end();
  });
  await new Promise((done) => web.listen(0, "127.0.0.1", done));
  const browser = await playwright[name].launch({ headless: true });
  try {
    const tab = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    await tab.goto("http://127.0.0.1:" + web.address().port + "/w/");
    const until = performance.now() + 15000;
    let got = {};
    let missing = ["frame"];
    while (missing.length && performance.now() < until) {
      await NodeTimersPromises.setTimeout(200);
      const frame = tab.frames().find((f) => f.url().includes("/w/f/"));
      if (!frame) continue;
      got = await (start === "index.html" ? frame.evaluate(state, scripts) : frame.evaluate(media));
      missing = Object.keys(got).filter((key) => got[key] !== true);
    }
    await tab.screenshot({ path: NodePath.join(report, `${name}-${start}-${scripts}.png`) });
    NodeAssert.deepEqual(missing, [], name + " " + start + " did not load " + missing.join(", "));
    NodeAssert.ok(seen.length > 0);
    for (const answer of seen)
      NodeAssert.equal(answer.policy, "same-origin", JSON.stringify(answer));
    // Only what a script makes later may first be asked for in the form the policy blocks.
    const blocked = seen.filter(
      (a) => a.mode === "no-cors" && !/\/(?:html|painted|v2)\./.test(a.resource),
    );
    NodeAssert.deepEqual(blocked, []);
    return { version: browser.version(), loaded: Object.keys(got), answers: seen.length };
  } finally {
    await browser.close();
    web.closeAllConnections();
    web.close();
  }
}
async function state(scripts) {
  const get = (id) => document.getElementById(id);
  const styled = (id) => getComputedStyle(get(id)).color === "rgb(1, 2, 3)";
  const painted = async (id) => {
    const url = /url\("(.*)"\)/.exec(getComputedStyle(get(id)).backgroundImage)?.[1] ?? "";
    if (!/^(?:data|blob):/.test(url)) return false;
    const image = new Image();
    image.src = url;
    return image.decode().then(
      () => image.naturalWidth > 0,
      () => false,
    );
  };
  const shown = (id) => get(id)?.naturalWidth > 0;
  const plays = (id) => get(id)?.readyState >= 1;
  const out = {
    image: shown("image"),
    set: shown("set"),
    input: get("input").getAttribute("src").startsWith("data:image/png"),
    poster: get("mp4").getAttribute("poster").startsWith("data:image/png"),
    svg: get("svg").getAttribute("href").startsWith("data:image/png"),
    sheet: styled("sheet"),
    imported: styled("imported"),
    inlineImport: styled("inline"),
    sheetImage: await painted("sheet"),
    importedImage: await painted("imported"),
    insideImage: await painted("inside"),
    attributeImage: await painted("attribute"),
    font: document.fonts.size > 0 && [...document.fonts].every((f) => f.status === "loaded"),
    mp4: plays("mp4"),
    webm: plays("webm"),
    mp3: plays("mp3"),
  };
  if (!scripts) return { ...out, noScript: window.ran === undefined };
  return {
    ...out,
    script: !!window.ran?.script,
    module: !!window.ran?.module,
    lateScript: !!window.ran?.late,
    newImage: !!window.ran?.newImage,
    fetchedAsStored: !!window.ran?.stored,
    lateSheet: styled("made"),
    htmlImage: shown("html"),
    lateVideo: plays("late"),
    paintedByScript: await painted("painted"),
  };
}
function media() {
  return { player: (document.querySelector("video,audio")?.readyState ?? 0) >= 1 };
}

const Scope = (await import(req.resolve("effect/Scope"))).Scope;
const scope = await Effect.runPromise((await import(req.resolve("effect/Scope"))).make());
try {
  await NodeFSP.mkdir(report, { recursive: true });
  const fixture = await bundle();
  const results = {};
  const failures = [];
  await Promise.all(
    ["chromium", "firefox", "webkit"].map(async (name) => {
      for (const [scripts, start] of [
        [true, "index.html"],
        [false, "index.html"],
        [true, "v.mp4"],
        [true, "v.webm"],
        [true, "a.mp3"],
      ])
        try {
          const key = [name, start, scripts ? "scripts on" : "scripts off"].join(" ");
          results[key] = await check(name, fixture, scripts, start);
        } catch (error) {
          failures.push(error);
        }
    }),
  );
  await NodeFSP.writeFile(NodePath.join(report, "files.json"), JSON.stringify(results, null, 2));
  for (const [name, { version, loaded, answers }] of Object.entries(results))
    console.log(
      name,
      version,
      loaded.length + " kinds loaded,",
      answers,
      "answers with the header",
    );
  for (const error of failures) console.error(error.message);
  if (failures.length) process.exitCode = 1;
} finally {
  await NodeFSP.rm(temp, { recursive: true, force: true });
}
