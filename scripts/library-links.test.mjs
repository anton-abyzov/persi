import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { brokenGuideLinks, headingIds } from "./library-links.mjs";

NodeTest.test("gives the heading ids the docs site gives", () => {
  const page = "# Title\n\n## Add a `key`\n\n### What's new?\n\n## What's new?\n\n##### Too deep\n";
  NodeAssert.deepEqual([...headingIds(page)], ["add-a-key", "whats-new", "whats-new-1"]);
});

NodeTest.test("leaves out the title and headings inside either kind of code fence", () => {
  const page = "# Title\n\n~~~md\n## In tildes\n~~~\n\n```md\n## In backticks\n```\n\n## Real\n";
  NodeAssert.deepEqual([...headingIds(page)], ["real"]);
});

NodeTest.test("reports a missing guide and a missing heading", () => {
  const files = { "docs/user/phone.md": "# Phone\n\n## Pair\n" };
  const read = (file) => files[file] ?? null;
  const features = [
    { id: "ok", guide: "phone#pair" },
    { id: "page-only", guide: "phone" },
    { id: "none" },
    { id: "title", guide: "phone#phone" },
    { id: "gone", guide: "watch" },
  ];
  NodeAssert.deepEqual(brokenGuideLinks(features, read), [
    "title: docs/user/phone.md has no heading #phone",
    "gone: docs/user/watch.md is missing",
  ]);
});
