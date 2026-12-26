import assert from "node:assert/strict";
import { test } from "node:test";
import { brokenGuideLinks, headingIds } from "./library-links.mjs";

test("gives the heading ids the docs site gives", () => {
  const page = "# Title\n\n## Add a `key`\n\n### What's new?\n\n## What's new?\n\n##### Too deep\n";
  assert.deepEqual([...headingIds(page)], ["add-a-key", "whats-new", "whats-new-1"]);
});

test("leaves out the title and headings inside either kind of code fence", () => {
  const page = "# Title\n\n~~~md\n## In tildes\n~~~\n\n```md\n## In backticks\n```\n\n## Real\n";
  assert.deepEqual([...headingIds(page)], ["real"]);
});

test("reports a missing guide and a missing heading", () => {
  const files = { "docs/user/phone.md": "# Phone\n\n## Pair\n" };
  const read = (file) => files[file] ?? null;
  const features = [
    { id: "ok", guide: "phone#pair" },
    { id: "page-only", guide: "phone" },
    { id: "none" },
    { id: "title", guide: "phone#phone" },
    { id: "gone", guide: "watch" },
  ];
  assert.deepEqual(brokenGuideLinks(features, read), [
    "title: docs/user/phone.md has no heading #phone",
    "gone: docs/user/watch.md is missing",
  ]);
});
