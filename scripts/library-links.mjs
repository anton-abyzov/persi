#!/usr/bin/env node
/**
 * Checks that every guide link in the feature library (docs/library.json)
 * leads to a guide, and a heading, that exists. It needs no installed
 * packages, so CI also runs it on pull requests that change only docs.
 *
 *   node scripts/library-links.mjs
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * The heading ids persi.dev gives a guide (persi-site, scripts/sync-docs.mjs):
 * levels 2 to 4, not the page title and not lines inside a code fence.
 */
export function headingIds(markdown) {
  const seen = new Map();
  const ids = new Set();
  let fenced = false;
  for (const line of markdown
    .replace(/\r\n/g, "\n")
    .replace(/^# .+\n/, "")
    .split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? null : /^#{2,4} (.+)$/.exec(line);
    if (!heading) continue;
    const base = heading[1]
      .replace(/`|\*\*|\[([^\]]*)\]\([^)]*\)/g, (_, label) => label ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const nth = seen.get(base) ?? 0;
    seen.set(base, nth + 1);
    const id = nth ? `${base}-${nth}` : base;
    if (/^[a-z0-9-]+$/.test(id)) ids.add(id);
  }
  return ids;
}

/** One line per broken guide link; `read` returns a file's text, or null when it is missing. */
export function brokenGuideLinks(features, read) {
  const problems = [];
  for (const { id, guide } of features) {
    if (!guide) continue;
    const [page, heading] = guide.split("#");
    const file = `docs/user/${page}.md`;
    const text = read(file);
    if (text === null) problems.push(`${id}: ${file} is missing`);
    else if (heading && !headingIds(text).has(heading))
      problems.push(`${id}: ${file} has no heading #${heading}`);
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = new URL("../", import.meta.url);
  const read = (file) => {
    const path = fileURLToPath(new URL(file, root));
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  };
  const { features } = JSON.parse(read("docs/library.json"));
  const problems = brokenGuideLinks(features, read);
  if (problems.length > 0) {
    console.error(
      `docs/library.json links to places that do not exist. Correct the entry or restore the heading:\n  ${problems.join("\n  ")}`,
    );
    process.exit(1);
  }
  console.log(
    `docs/library.json: ${features.filter((f) => f.guide).length} guide links lead somewhere`,
  );
}
