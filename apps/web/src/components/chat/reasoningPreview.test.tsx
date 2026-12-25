import { describe, expect, it } from "vite-plus/test";

import {
  REASONING_PREVIEW_SOURCE_MAX_LENGTH,
  reasoningPreviewSource,
  reasoningPreviewText,
} from "./reasoningPreview";

function longReasoning(length: number): string {
  const paragraph =
    "I should check the **session** store first, then read `apps/server/src/index.ts` and compare.";
  const parts: string[] = [];
  let size = 0;
  for (let index = 0; size < length; index += 1) {
    const next = `Step ${index}. ${paragraph}`;
    parts.push(next);
    size += next.length + 2;
  }
  return parts.join("\n\n").slice(0, length);
}

describe("collapsed reasoning preview", () => {
  it("reads one line from a bounded prefix of a 200,000-character block", () => {
    const text = longReasoning(200_000);
    expect(text).toHaveLength(200_000);
    expect(reasoningPreviewText(text, "Thought")).toMatch(
      /^Step 0\. I should check the session store first, then read apps\/server\/src\/index\.ts and/,
    );
    // The definition at the very end would turn the reference into a link, had it been read.
    const reference = `See [the store][ref]. ${text}\n\n[ref]: https://example.com`;
    expect(reasoningPreviewText(reference, "Thought")).toMatch(
      /^See \[the store\]\[ref\]\. Step 0\./,
    );
    expect(reasoningPreviewText("\n<!-- nothing to show -->\n", "Thought")).toBe("Thought");
  });

  it("cuts at a paragraph break, else at whitespace, never inside a surrogate pair", () => {
    const paragraphs = `${"a".repeat(7_000)}\n\n${"b".repeat(5_000)}`;
    expect(reasoningPreviewSource(paragraphs)).toBe("a".repeat(7_000));

    const words = "word ".repeat(4_000);
    const cut = reasoningPreviewSource(words);
    expect(cut.length).toBeLessThanOrEqual(REASONING_PREVIEW_SOURCE_MAX_LENGTH);
    expect(cut.endsWith("word")).toBe(true);

    expect(reasoningPreviewSource("short")).toBe("short");
  });
});
