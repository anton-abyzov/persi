import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  problems,
  testsInResults,
  testsInSource,
} from "../../apps/android/scripts/check-smoke-parts.mjs";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const job = (workflow, name) =>
  new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [\\w-]+:\\n|$)`).exec(
    workflow.slice(workflow.indexOf("\njobs:")),
  )?.[1] ?? "";

const ios = read(".github/workflows/ios-device-layout.yml");
const android = read(".github/workflows/android.yml");

const layoutTests = (device) =>
  [...job(ios, "layout").matchAll(/device: (\w+)\n\s+tests: \|\n((?: {14}\S.*\n)+)/g)]
    .filter(([, on]) => on === device)
    .flatMap(([, , tests]) => tests.trim().split(/\s+/));

test("the iOS parts together run every layout test the single job ran", () => {
  assert.deepEqual(layoutTests("iPhone"), [
    "PhoneWidthLayoutTests",
    "TranscriptWidthProbeTests",
    "AdaptiveDrawerTests/testCenteredHeaderNeverAsksForMoreThanItIsOffered",
    "AdaptiveDrawerTests/testLeadingHeaderNeverAsksForMoreThanItIsOffered",
    "AdaptiveDrawerTests/testHeaderWithEmptySidesStillShowsItsTitle",
  ]);
  assert.deepEqual(layoutTests("iPad").sort(), [
    "AdaptiveSplitTests",
    "IPadLayoutTests",
    "PhoneWidthLayoutTests/testCoordinatorReceiptsAtPhoneWidth",
    "RotationSettleTests",
  ]);
});

// Xcode passes when a name matches nothing, so a renamed test would leave the check unnoticed.
test("every layout test the iOS parts name exists", () => {
  for (const name of [...layoutTests("iPhone"), ...layoutTests("iPad")]) {
    const [type, method] = name.split("/");
    const source = read(`apps/ios/App/Tests/${type}.swift`);
    assert.match(source, new RegExp(`class ${type}: XCTestCase`));
    assert.match(source, new RegExp(`func ${method ?? "test\\w+"}\\(`), name);
  }
});

test("the check with the old iOS name fails unless every part passed", () => {
  const verdict = job(ios, "matrix");
  assert.match(verdict, /name: iPhone widths \(SE, 16, 17, Pro Max, Air, Duo\)\n/);
  assert.match(verdict, /needs: \[build, package, layout\]\n\s+if: always\(\)/);
  assert.match(verdict, /length == 3 and all\(\.\[\]; \.result == "success"\)/);
  for (const name of ["build", "package", "layout"]) {
    assert.doesNotMatch(job(ios, name), /continue-on-error/, name);
  }
});

test("the Android parts run the slow list and everything else, on the result check's phones", () => {
  const smoke = job(android, "smoke");
  assert.match(smoke, /\n\s+part: \[0, 1\]\n/);
  assert.match(smoke, /FILTER: \$\{\{ matrix\.part == 1 && 'class' \|\| 'notClass' \}\}/);
  assert.match(
    smoke,
    /RunnerArguments\.\$\{\{ env\.FILTER \}\}=\$\(paste -sd, scripts\/slow-smoke-tests\.txt\)"/,
  );
  const levels = (text) => /api-level: \[([^\]]+)\]/.exec(text)?.[1];
  assert.equal(levels(smoke), "34, 35");
  assert.equal(levels(job(android, "smoke-result")), levels(smoke));
  const result = job(android, "smoke-result");
  assert.match(result, /name: Smoke test on emulator \(API \$\{\{ matrix\.api-level \}\}\)/);
  assert.match(result, /needs: smoke\n    if: always\(\)/);
  assert.match(result, /if: needs\.smoke\.result != 'success'\n[\s\S]*?exit 1/);
  assert.match(
    result,
    /run: node scripts\/check-smoke-parts\.mjs app\/src\/androidTest build\/smoke-parts/,
  );
  const artifact = "android-smoke-api-${{ matrix.api-level }}-part-";
  assert.ok(smoke.includes(`name: ${artifact}\${{ matrix.part }}`));
  assert.ok(result.includes(`pattern: ${artifact}*`));
  for (const text of [smoke, result]) assert.doesNotMatch(text, /continue-on-error/);
});

// An artifact name can be used once in a run, so without this a second attempt fails at the upload.
test("a second attempt can replace the first one's files", () => {
  for (const text of [ios, job(android, "smoke")]) {
    const uploads = text.split("uses: actions/upload-artifact@").slice(1);
    assert.ok(uploads.length > 0);
    for (const upload of uploads)
      assert.match(upload.split(/\n\s+- name: /)[0], /\n\s+overwrite: true\n/);
  }
});

const folder = "apps/android/app/src/androidTest/kotlin/com/specwithcode/android/";

// A renamed test would fall back to part 0 and make it slow again without a failure.
test("every slow emulator test exists and is listed once", () => {
  const slow = read("apps/android/scripts/slow-smoke-tests.txt").trimEnd().split("\n");
  assert.equal(new Set(slow).size, slow.length);
  const found = new Set(
    readdirSync(new URL(folder, root), { recursive: true })
      .filter((name) => name.endsWith(".kt"))
      .flatMap((name) => testsInSource(read(folder + name))),
  );
  assert.ok(slow.length > 0 && slow.length < found.size);
  for (const name of slow) assert.ok(found.has(name), name);
});

test("every @Test in the emulator sources is found", () => {
  for (const file of readdirSync(new URL(folder, root), { recursive: true }).filter((name) =>
    name.endsWith(".kt"),
  )) {
    const source = read(folder + file);
    const marks = source.match(/^\s*@Test\b/gm)?.length ?? 0;
    const found = testsInSource(source);
    assert.equal(found.length, marks, file);
    assert.equal(new Set(found).size, marks, file);
    for (const name of found) assert.doesNotMatch(name, /undefined/, file);
  }
});

test("a missing, repeated or failed emulator test is a problem", () => {
  const expected = testsInSource(
    "package a.b\n\nclass One {\n  @Test fun first() {}\n  @Test\n  fun second() {}\n  fun helper() {}\n}\nclass Two {\n  @Test fun third() {}\n}\n",
  );
  assert.deepEqual(expected, ["a.b.One#first", "a.b.One#second", "a.b.Two#third"]);
  const results = testsInResults(`<testsuite>
    <testcase name="first" classname="a.b.One" time="1" />
    <testcase name="second" classname="a.b.One" time="1"><skipped/></testcase>
    <testcase name="third" classname="a.b.Two" time="1"></testcase></testsuite>`);
  assert.deepEqual(problems(expected, results), []);
  assert.deepEqual(problems(expected, results.slice(1)), ["did not run: a.b.One#first"]);
  assert.deepEqual(problems(expected, [...results, results[0]]), ["ran 2 times: a.b.One#first"]);
  assert.deepEqual(problems(expected, []).length, 3);
  assert.deepEqual(problems([], []), ["no tests found in the sources"]);
  assert.deepEqual(problems(expected.slice(1), results), [
    "not found in the sources: a.b.One#first",
  ]);
  const failed = testsInResults(
    '<testcase name="first" classname="a.b.One"><failure>no</failure></testcase>',
  );
  assert.deepEqual(problems(["a.b.One#first"], failed), ["failed: a.b.One#first"]);
});
