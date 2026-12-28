import assert from "node:assert/strict";
import { test } from "node:test";

import { fileURLToPath } from "node:url";

import {
  classify,
  isIosProductLine,
  OLD_IOS_PRODUCT_NAME,
  OLD_NAME_SPELLINGS,
  renameLine,
  scanIosProductNames,
  SI_BLOCKED_SPELLINGS,
} from "./persi-rename.mjs";

const kind = (file, line) => classify(file, line, line.indexOf("SpecWithCode")).kind;

test("renames visible text", () => {
  assert.equal(
    renameLine("apps/web/src/a.tsx", 'title="Restart SpecWithCode to update"').text,
    'title="Restart Persi to update"',
  );
  assert.equal(renameLine("docs/a.md", "SpecWithCode's threads").text, "Persi's threads");
});

test("keeps identifiers, paths and file names", () => {
  for (const line of [
    "open /Applications/SpecWithCode.app",
    "SpecWithCode-${version}-${arch}.${ext}",
    "const SpecWithCodeWatch = 1",
    "com.SpecWithCode.thing",
    'path.join(home, "SpecWithCode", "bin")',
    'label: "SpecWithCode Desktop",',
    'if (name === "SpecWithCode") return',
    "/^(?:Persi|SpecWithCode) (\\d+)$/",
    '"user-agent": "SpecWithCode",',
  ]) {
    assert.equal(kind("apps/server/src/a.ts", line), "b", line);
  }
});

test("renames one mention and keeps another on the same line", () => {
  assert.equal(
    renameLine("apps/server/src/a.ts", "SpecWithCode lives in SpecWithCode.app").text,
    "Persi lives in SpecWithCode.app",
  );
});

test("leaves notices and other surfaces alone", () => {
  assert.equal(kind("THIRD_PARTY_NOTICES.md", "SpecWithCode includes"), "c");
  assert.equal(kind("CHANGELOG.md", "SpecWithCode 1.0.0"), "c");
});

test("mobile apps, store listings, the website and the extension are visible text too", () => {
  assert.equal(kind("apps/ios/App/Info.plist", "<string>SpecWithCode</string>"), "a");
  assert.equal(kind("apps/marketing/src/pages/index.astro", "<h1>SpecWithCode</h1>"), "a");
  assert.equal(
    kind("apps/chrome-extension/manifest.json", '  "name": "SpecWithCode Browser",'),
    "a",
  );
  assert.equal(kind("apps/android/play/listing/en-US/title.txt", "SpecWithCode for Android"), "a");
});

test("visible copy may not present Persi as a renamed product", () => {
  assert.equal(kind("apps/web/src/branding.ts", 'const NOTE = "formerly SpecWithCode";'), "a");
  assert.equal(kind("apps/ios/docs/app-store.md", "Formerly SpecWithCode"), "a");
  assert.equal(
    kind(
      "apps/server/src/a.ts",
      "// Read back under the earlier name, SpecWithCode, from old builds.",
    ),
    "b",
  );
  for (const line of [
    "Spec With Code",
    "GET SPECWITHCODE. IT'S FREE.",
    "Persi（原名 SpecWithCode）",
  ]) {
    assert.match(line, OLD_NAME_SPELLINGS, line);
  }
  for (const line of [
    "SPECWITHCODE_MCP_URL",
    ".SPECWITHCODE/USERDATA",
    "__SPECWITHCODE_TERMINAL_ENV__",
  ]) {
    assert.doesNotMatch(line, OLD_NAME_SPELLINGS, line);
  }
});

test("SI is spelled out only as two words", () => {
  for (const line of [
    "SI is short for super intelligence: the models you already use, working as one.",
    "Persi is one SI (super intelligence) for all your work",
    "SI / SUPER INTELLIGENCE",
  ]) {
    assert.doesNotMatch(line, SI_BLOCKED_SPELLINGS, line);
  }
  for (const line of [
    "one superintelligence for all your work",
    "Superintelligent",
    "super-intelligence",
    "your personal super intelligence",
    "Personal Superintelligence",
  ]) {
    assert.match(line, SI_BLOCKED_SPELLINGS, line);
  }
});

test("an iPhone or Watch bundle may not be named after the earlier product", () => {
  for (const line of [
    "        PRODUCT_NAME: SpecWithCode",
    "        PRODUCT_NAME: SpecWithCodeWatch",
    '    productName: "SpecWithCode"',
    'APP="$DERIVED_DATA/Build/Products/Debug-iphonesimulator/SpecWithCode.app"',
    'xcrun simctl install "$watch" "$PHONE_APP/Watch/SpecWithCodeWatch.app"',
    "PlugIns/SpecWithCodeVoiceActivity.appex",
    `--predicate 'process == "SpecWithCode"'`,
    `--predicate "process == 'SpecWithCode'"`,
    "SpecWithCodeUITests-Runner.app",
    "PlugIns/SpecWithCodeTests.xctest",
    "xcodebuild PRODUCT_NAME=SpecWithCode build",
  ]) {
    assert.match(line, OLD_IOS_PRODUCT_NAME, line);
  }
  for (const line of [
    "        PRODUCT_NAME: Persi",
    "        PRODUCT_MODULE_NAME: SpecWithCode",
    "  SpecWithCodeWatch:",
    "xcodebuild -project SpecWithCode.xcodeproj -scheme SpecWithCode",
    "-only-testing:SpecWithCodeUITests/DuoFoldUITests",
    "        PRODUCT_BUNDLE_IDENTIFIER: com.specwithcode.ios",
  ]) {
    assert.doesNotMatch(line, OLD_IOS_PRODUCT_NAME, line);
  }
});

test("this checkout builds no iPhone or Watch bundle with the earlier name", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  assert.deepEqual(scanIosProductNames(root), []);
});

test("a workflow may name the Mac app of an old release, and no iPhone or Watch bundle", () => {
  const desktop = ".github/workflows/desktop-windows-linux.yml";
  assert.equal(
    isIosProductLine(desktop, "# Persi.app from this build, SpecWithCode.app before."),
    false,
  );
  assert.equal(isIosProductLine(desktop, 'open "SpecWithCode (Nightly).app"'), false);
  for (const line of [
    'APP="$DD/Debug-iphonesimulator/SpecWithCodeWatch.app"',
    '  -archivePath "$OUT/SpecWithCode.xcarchive" \\',
    "asc builds upload --ipa SpecWithCode.ipa",
    "PRODUCT_NAME=SpecWithCode",
  ]) {
    assert.equal(isIosProductLine(".github/workflows/release-macos.yml", line), true, line);
  }
  assert.equal(
    isIosProductLine(".github/workflows/ios-device-layout.yml", 'APP="build/SpecWithCode.app"'),
    true,
  );
});
