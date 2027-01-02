// The emulator tests run in parts on separate runners. This compares the parts' JUnit files with
// the test sources: every test must appear once, in one part, and none may have failed.
//
// usage: node scripts/check-smoke-parts.mjs <androidTest source folder> <folder with the parts' results>
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const filesUnder = (folder, pattern) =>
  fs.existsSync(folder)
    ? fs
        .readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && pattern.test(entry.name))
        .map((entry) => path.join(entry.parentPath, entry.name))
        .sort()
    : [];

/** "package.Class#method" for each @Test in one Kotlin file. */
export function testsInSource(source) {
  const pkg = /^package\s+([\w.]+)/m.exec(source)?.[1];
  const tests = [];
  let owner;
  let marked = false;
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  for (const [, type, test, name] of code.matchAll(
    /^(?:\w+ )*class (\w+)|(@Test\b)|\bfun (`[^`]+`|\w+)\s*\(/gm,
  )) {
    if (type) owner = type;
    else if (test) marked = true;
    else if (marked) {
      tests.push(`${pkg}.${owner}#${name.replaceAll("`", "")}`);
      marked = false;
    }
  }
  return tests;
}

/** Each test case of one JUnit file, with whether it failed. */
export function testsInResults(xml) {
  return [...xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)].map(
    ([, attributes, , body = ""]) => {
      const read = (name) => new RegExp(`\\s${name}="([^"]*)"`).exec(attributes)?.[1];
      return {
        test: `${read("classname")}#${read("name")}`,
        failed: /<(failure|error)\b/.test(body),
      };
    },
  );
}

export function problems(expected, results) {
  const runs = new Map();
  for (const { test } of results) runs.set(test, (runs.get(test) ?? 0) + 1);
  return [
    ...(expected.length === 0 ? ["no tests found in the sources"] : []),
    ...expected.filter((test) => !runs.has(test)).map((test) => `did not run: ${test}`),
    ...[...runs.keys()]
      .filter((test) => !expected.includes(test))
      .map((test) => `not found in the sources: ${test}`),
    ...[...runs]
      .filter(([, count]) => count > 1)
      .map(([test, count]) => `ran ${count} times: ${test}`),
    ...results.filter(({ failed }) => failed).map(({ test }) => `failed: ${test}`),
  ];
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [sources, parts] = process.argv.slice(2);
  const expected = filesUnder(sources, /\.kt$/).flatMap((file) =>
    testsInSource(fs.readFileSync(file, "utf8")),
  );
  const results = filesUnder(parts, /^TEST-.*\.xml$/).flatMap((file) =>
    testsInResults(fs.readFileSync(file, "utf8")),
  );
  const found = problems(expected, results);
  for (const problem of found) console.log(`::error::${problem}`);
  console.log(
    `${expected.length} tests in the sources, ${results.length} results, ${found.length} problems`,
  );
  process.exitCode = found.length > 0 ? 1 : 0;
}
