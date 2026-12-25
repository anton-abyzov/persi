import { describe, expect, it } from "vite-plus/test";

import {
  compactCatalog,
  compactThreadList,
  holdsPromptPreview,
  instanceCatalog,
  largestThatFits,
  MCP_RESULT_MAX_BYTES,
  newestItemsThatFit,
  pageThatFits,
  SAME_AS_SUMMARY,
  serializedBytes,
  withoutRepeatedSummary,
  withPromptPreview,
} from "./mcpResultBudget.ts";

const modelCount = (provider: object | undefined) =>
  (provider as { readonly modelCount?: number } | undefined)?.modelCount;

describe("mcpResultBudget", () => {
  it("stays under an MCP client's 25,000-token spill limit at 2 bytes per token", () => {
    expect(MCP_RESULT_MAX_BYTES / 2).toBeLessThan(25_000);
  });

  it("counts UTF-8 bytes, not characters", () => {
    expect(serializedBytes("é")).toBe(4);
    expect(serializedBytes({ a: [1, 2] })).toBe(11);
  });

  it("keeps the newest items that fit, counting separators", () => {
    const items = ["aaaa", "bbbb", "cccc"];
    // Each item is 6 bytes with quotes, plus 1 for its comma.
    expect(newestItemsThatFit(items, 10, 10 + 7 * 2)).toBe(2);
    expect(newestItemsThatFit(items, 10, 10 + 7 * 3)).toBe(3);
    expect(newestItemsThatFit(items, 10, 10 + 6)).toBe(0);
    expect(newestItemsThatFit([], 10, 5)).toBe(0);
  });

  it("finds the largest size that still fits", () => {
    expect(largestThatFits(100, (n) => n <= 37)).toBe(37);
    expect(largestThatFits(100, () => true)).toBe(100);
    expect(largestThatFits(100, () => false)).toBe(0);
  });

  const option = { id: "effort", label: "Effort", options: ["low", "medium", "high"] };
  type Catalog = ReturnType<typeof catalog>;
  type Provider = Catalog["providers"][number];
  type Model = Provider["models"][number];
  const catalog = (counts: ReadonlyArray<number>) => ({
    parentThreadId: null,
    providers: counts.map((count, index) => ({
      providerInstanceId: `instance-${index}`,
      models: Array.from({ length: count }, (_, model) => ({
        id: `instance-${index}/model-${model}`,
        label: `Model ${model} of instance ${index}`,
        options: [option, option],
        ...(model === 0 ? { paid: true } : {}),
      })),
    })),
  });

  it("returns a catalog that fits unchanged", () => {
    const full = catalog([3, 4]);
    expect(compactCatalog(full, 40_000)).toBe(full);
  });

  it("drops model options and keeps every model id, label and flag", () => {
    const full = catalog([3, 40, 5]);
    expect(serializedBytes(full)).toBeGreaterThan(5_000);
    const compact = compactCatalog(full, 5_000);
    expect(serializedBytes(compact)).toBeLessThanOrEqual(5_000);
    expect(compact.detail?.view).toBe("compact");
    expect(compact.providers.map((provider) => provider.models.length)).toEqual([3, 40, 5]);
    for (const provider of compact.providers) {
      expect(provider.models.every((model) => model.options === undefined)).toBe(true);
      expect(provider.models[0]?.paid).toBe(true);
      expect(provider.models[0]?.label).not.toBeNull();
      expect(modelCount(provider)).toBeUndefined();
    }
  });

  it("cuts labels, then the longest lists, when ids alone do not fit", () => {
    const full = catalog([3, 400, 5]);
    const compact = compactCatalog(full, 6_000);
    expect(serializedBytes(compact)).toBeLessThanOrEqual(6_000);
    const [small, large, other] = compact.providers;
    expect(small?.models).toHaveLength(3);
    expect(other?.models).toHaveLength(5);
    expect(modelCount(large)).toBe(400);
    expect(large?.models.length).toBeLessThan(400);
    expect(large?.models.length).toBeGreaterThan(0);
    expect(
      compact.providers.every((provider) => provider.models.every((m) => m.label === null)),
    ).toBe(true);
  });

  it("pages one instance in full by model offset", () => {
    const full = catalog([3, 100]);
    const seen: Array<string> = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page: ReturnType<typeof instanceCatalog<Model, Provider, typeof full>> =
        instanceCatalog(full, "instance-1", offset, 4_000);
      expect(page).toBeDefined();
      expect(serializedBytes(page)).toBeLessThanOrEqual(4_000);
      expect(page!.providers).toHaveLength(1);
      expect(modelCount(page!.providers[0])).toBe(100);
      for (const model of page!.providers[0]!.models) {
        expect(model.options).toEqual([option, option]);
        seen.push(model.id);
      }
      offset = page!.detail.nextModelOffset ?? null;
    }
    expect(seen).toEqual(full.providers[1]!.models.map((model) => model.id));
  });

  it("returns a small instance whole and refuses an unknown one", () => {
    const full = catalog([3, 100]);
    const page = instanceCatalog(full, "instance-0", 0, 40_000);
    expect(page?.providers[0]?.models).toHaveLength(3);
    expect(modelCount(page?.providers[0])).toBeUndefined();
    expect(page?.detail.nextModelOffset).toBeNull();
    expect(instanceCatalog(full, "missing", 0, 40_000)).toBeUndefined();
  });

  it("sends a long repeated task result once and keeps a different or short one", () => {
    const long = "r".repeat(500);
    expect(withoutRepeatedSummary(long, long)).toBe(SAME_AS_SUMMARY);
    expect(withoutRepeatedSummary(long, `${long}!`)).toBe(`${long}!`);
    expect(withoutRepeatedSummary("done", "done")).toBe("done");
    expect(withoutRepeatedSummary(long, null)).toBeNull();
    expect(withoutRepeatedSummary(null, long)).toBe(long);
  });

  it("previews a long routine prompt with its full length and leaves a short one alone", () => {
    const short = { id: "a", prompt: "check the build" };
    expect(withPromptPreview(short, 20)).toBe(short);
    const cut = withPromptPreview({ id: "b", prompt: "p".repeat(900) }, 20);
    expect(cut.prompt).toBe(`${"p".repeat(20)}…`);
    expect(cut.promptChars).toBe(900);
    expect(cut.id).toBe("b");
    // A cut never leaves half of a surrogate pair.
    expect(withPromptPreview({ prompt: `${"p".repeat(19)}😀${"p".repeat(50)}` }, 20).prompt).toBe(
      `${"p".repeat(19)}…`,
    );
  });

  it("spots a prompt built from a preview, however it was edited", () => {
    const whole = Array.from(
      { length: 120 },
      (_, index) => `Step ${index}: do part ${index * 7}.`,
    ).join(" ");
    const preview = withPromptPreview({ prompt: whole }).prompt;
    const head = preview.slice(0, -1);
    expect(holdsPromptPreview(preview, whole)).toBe(true);
    expect(holdsPromptPreview(`${preview} Also post the result.`, whole)).toBe(true);
    // Changed early on, with the cut left where it was.
    expect(holdsPromptPreview(preview.replace("Step 2:", "Stage two:"), whole)).toBe(true);
    // The ellipsis rewritten, trimmed or dropped, with or without more text.
    expect(holdsPromptPreview(`${head}...`, whole)).toBe(true);
    expect(holdsPromptPreview(`${head.trimEnd()}…`, whole)).toBe(true);
    expect(holdsPromptPreview(head, whole)).toBe(true);
    expect(holdsPromptPreview(`${head}\nAlso post the result.`, whole)).toBe(true);
  });

  it("lets a real edit of the whole prompt through", () => {
    const whole = Array.from(
      { length: 120 },
      (_, index) => `Step ${index}: do part ${index * 7}.`,
    ).join(" ");
    expect(holdsPromptPreview(whole, whole)).toBe(false);
    expect(holdsPromptPreview(`${whole} Also post the result.`, whole)).toBe(false);
    expect(holdsPromptPreview(`${whole}...`, whole)).toBe(false);
    expect(holdsPromptPreview(whole.replace("Step 2:", "Stage two:"), whole)).toBe(false);
    expect(holdsPromptPreview(whole.replace("Step 90:", "Stage ninety:"), whole)).toBe(false);
    // The end rewritten, the text after the cut kept.
    expect(holdsPromptPreview(`${whole.slice(0, 900)} Then stop.`, whole)).toBe(false);
    expect(holdsPromptPreview("A new prompt.", whole)).toBe(false);
    expect(holdsPromptPreview("short…", "short")).toBe(false);
    // Deleting the last character of a prompt just over the limit loses nothing worth a refusal.
    const justOver = "w".repeat(150) + " and ".repeat(30) + "x";
    expect(holdsPromptPreview(justOver.slice(0, -1), justOver)).toBe(false);
    // A prompt that really has an ellipsis at the cut, sent back whole.
    const real = `${"q".repeat(300)}… ${"and more ".repeat(20)}`;
    expect(holdsPromptPreview(real, real)).toBe(false);
  });

  it("pages within a byte limit, reaches every item once and never stalls on a large one", () => {
    const items = [10, 5_000, 10, 10, 3_000, 10].map((size, index) => ({
      index,
      text: "x".repeat(size),
    }));
    const seen: Array<number> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const { page, nextCursor }: ReturnType<typeof pageThatFits<(typeof items)[number]>> =
        pageThatFits(items, { cursor, limit: 4, maxBytes: 1_000 });
      expect(page.length).toBeGreaterThan(0);
      expect(page.length).toBeLessThanOrEqual(4);
      if (page.length > 1) expect(serializedBytes(page)).toBeLessThanOrEqual(1_000);
      seen.push(...page.map((item) => item.index));
      cursor = nextCursor;
    }
    expect(seen).toEqual([0, 1, 2, 3, 4, 5]);
    expect(pageThatFits(items, { cursor: 9, limit: 4, maxBytes: 1_000 })).toEqual({
      page: [],
      nextCursor: null,
    });
  });

  it("drops what a thread row repeats and keeps what differs", () => {
    const row = (id: string, extra: object = {}) => ({
      threadId: id,
      threadRef: `studio://thread/env-a/${id}`,
      environmentId: "env-a",
      projectId: "project-1",
      machine: { id: "a", label: "A", environmentId: "env-a" },
      ownerMachineId: "env-a",
      executionMachineId: "env-a",
      ...extra,
    });
    const list = {
      projectId: "project-1",
      members: [
        { environmentId: "env-a", machine: { id: "a", label: "A", environmentId: "env-a" } },
        { environmentId: "env-b" },
      ],
      threads: [
        row("same"),
        row("moved", { executionMachineId: "env-b" }),
        row("other", { environmentId: "env-b", projectId: "project-2", ownerMachineId: "env-b" }),
      ],
      nextCursor: null,
      total: 3,
    };
    const compact = compactThreadList(list, {
      cursor: 0,
      servingEnvironmentId: "env-a",
      maxBytes: 40_000,
    });
    expect(compact.total).toBe(3);
    expect(compact.threads[0]).toEqual({
      threadId: "same",
      threadRef: "studio://thread/env-a/same",
      environmentId: "env-a",
    });
    expect(compact.threads[1]).toMatchObject({
      ownerMachineId: "env-a",
      executionMachineId: "env-b",
    });
    expect(compact.threads[1]).not.toHaveProperty("machine");
    // env-b's member names no machine, so the row keeps its own.
    expect(compact.threads[2]).toMatchObject({
      projectId: "project-2",
      machine: { id: "a" },
      ownerMachineId: "env-b",
      executionMachineId: "env-a",
    });
  });

  it("keeps a row's machine ids when the list names no environment for it", () => {
    const list = {
      projectId: "project-1",
      threads: [{ threadId: "t", ownerMachineId: "env-r", executionMachineId: "env-r" }],
      nextCursor: null,
    };
    const remote = compactThreadList(list, {
      cursor: 0,
      servingEnvironmentId: null,
      maxBytes: 40_000,
    });
    expect(remote.threads[0]).toEqual(list.threads[0]);
    const local = compactThreadList(list, {
      cursor: 0,
      servingEnvironmentId: "env-r",
      maxBytes: 40_000,
    });
    expect(local.threads[0]).toEqual({ threadId: "t" });
  });

  it("ends a thread page where it stops fitting and continues from there", () => {
    const threads = Array.from({ length: 30 }, (_, index) => ({
      threadId: `thread-${index}`,
      environmentId: "env-a",
      title: "t".repeat(400),
    }));
    const list = { projectId: "project-1", threads, nextCursor: 80 as number | null };
    const cut = compactThreadList(list, {
      cursor: 50,
      servingEnvironmentId: null,
      maxBytes: 4_000,
    });
    expect(serializedBytes(cut)).toBeLessThanOrEqual(4_000);
    expect(cut.threads.length).toBeLessThan(30);
    expect(cut.threads).toEqual(threads.slice(0, cut.threads.length));
    expect(cut.nextCursor).toBe(50 + cut.threads.length);
    const whole = compactThreadList(list, {
      cursor: 50,
      servingEnvironmentId: null,
      maxBytes: 40_000,
    });
    expect(whole.threads).toHaveLength(30);
    expect(whole.nextCursor).toBe(80);
  });
});
