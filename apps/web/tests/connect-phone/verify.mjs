// Headless checks and screenshots of connecting a phone from the desktop (2086).
// Run from the repository root after building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/connect-phone/vite.config.ts
//   node apps/web/tests/connect-phone/verify.mjs /absolute/evidence-dir-outside-the-repository
// Set STUDIO_TEST_CHROMIUM (or STUDIO_CHROME) to a headless Chromium. Always headless.
// Exits non-zero when a press makes no code or more than one, an old name is back, or a
// screen is wider than the window.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const assert = NodeAssert.default;
const repository = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));
const site = NodePath.join(repository, ".artifacts/connect-phone/site");

const output = process.argv[2];
if (!output || !NodePath.isAbsolute(output))
  throw new Error("Give an absolute evidence directory outside the repository.");
const fromRepository = NodePath.relative(repository, NodePath.resolve(output));
if (
  fromRepository !== ".." &&
  !fromRepository.startsWith(`..${NodePath.sep}`) &&
  !NodePath.isAbsolute(fromRepository)
)
  throw new Error(`The evidence directory is inside the repository: ${output}`);
await NodeFSP.access(NodePath.join(site, "index.html"));
await NodeFSP.mkdir(output, { recursive: true });

process.env.PWDEBUG = "0";
const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.join(repository, "apps/server/package.json"))(
      "playwright-core",
    );

const MIME = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };
const server = NodeHttp.createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, "http://localhost").pathname;
    const file = NodePath.resolve(site, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!file.startsWith(site + NodePath.sep)) return void res.writeHead(403).end();
    const body = await NodeFSP.readFile(file);
    res.writeHead(200, { "Content-Type": MIME[NodePath.extname(file)] ?? "text/html" }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;

const OLD_NAMES = /private QR|pairing (link|code)|Cannot use Connect|specwithcode/iu;
const button = (page, name) => page.getByRole("button", { name, exact: true });
const codes = (page) => page.evaluate(() => window.codesMade);
const qrDialog = (page) => page.getByTestId("phone-qr-dialog");

/** After a press: the QR dialog is up with one code, the add dialog is gone, focus is inside. */
async function oneCode(page) {
  await qrDialog(page).getByText("Works once, until").waitFor();
  await page.getByTestId("add-device-dialog").waitFor({ state: "detached" });
  await page.waitForTimeout(400);
  assert.equal(await codes(page), 1, "one press makes one code");
  assert.ok(
    await qrDialog(page).evaluate((node) => node.contains(document.activeElement)),
    "focus is in the QR dialog",
  );
}
const press = (page) =>
  page.getByTestId("add-device-dialog").getByRole("button", { name: "Show QR code" }).click();

const SCENES = {
  "add-account": null,
  "add-no-account": null,
  card: null,
  "qr-tailnet": null,
  "qr-lan": null,
  "qr-expired": null,
  "qr-no-address": null,
  handoff: async (page) => {
    await press(page);
    await oneCode(page);
  },
  "handoff-menu": async (page) => {
    await press(page);
    await oneCode(page);
  },
  "handoff-no-address": async (page) => {
    await press(page);
    await button(page, "Turn on Network access").click();
    await qrDialog(page).getByRole("button", { name: "Show QR code" }).waitFor();
    await page.waitForTimeout(400);
    assert.equal(await codes(page), 0, "an address turned on later makes no code by itself");
    await qrDialog(page).getByRole("button", { name: "Show QR code" }).click();
    await oneCode(page);
  },
};

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.STUDIO_TEST_CHROMIUM ?? process.env.STUDIO_CHROME,
});
const failures = [];
try {
  for (const [scene, drive] of Object.entries(SCENES))
    for (const [theme, width, height] of [
      ["light", 1000, 720],
      ["dark", 1000, 720],
      ["light", 390, 844],
    ]) {
      const name = `${scene}-${theme}-${width}`;
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      try {
        await page.goto(`${origin}/?scene=${scene}&theme=${theme}`);
        await page.locator(`[data-scene="${scene}"]`).waitFor({ state: "attached" });
        await page.waitForTimeout(400);
        if (drive) await drive(page);
        const body = await page.evaluate(() => document.body.innerText);
        assert.ok(!OLD_NAMES.test(body), `an old name is on screen: ${body.match(OLD_NAMES)?.[0]}`);
        const wide = await page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth,
        );
        assert.ok(!wide, "wider than the window");
        assert.deepEqual(errors, []);
        console.log(`ok   ${name}`);
      } catch (error) {
        failures.push(name);
        console.error(`FAIL ${name}: ${error.message}`);
      }
      await page.screenshot({ path: NodePath.join(output, `${name}.png`) });
      await page.close();
    }
} finally {
  await browser.close();
  server.close();
}
if (failures.length > 0) process.exitCode = 1;
