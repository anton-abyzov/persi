/**
 * Size limits for MCP tool results. Claude Code saves a result over about
 * 25,000 tokens to a file and hands the agent a notice instead, so the
 * caller loses the reply. JSON of ids and short words runs about 2 to 4 bytes
 * per token; 40,000 bytes stays under 20,000 tokens even at 2 bytes per token.
 */
export const MCP_RESULT_MAX_BYTES = 40_000;

/** Stands in for a later result that repeats `summary`, so a long result is sent once. */
export const SAME_AS_SUMMARY = "Same as summary.";
const REPEATED_SUMMARY_MIN_CHARS = 200;

/**
 * A delegated task's later terminal result is usually its `summary` again.
 * A long repeat is replaced by a short pointer; a short one is cheaper to send
 * than to explain.
 */
export const withoutRepeatedSummary = (
  summary: string | null,
  latestTerminalSummary: string | null,
): string | null =>
  latestTerminalSummary !== null &&
  latestTerminalSummary === summary &&
  latestTerminalSummary.length >= REPEATED_SUMMARY_MIN_CHARS
    ? SAME_AS_SUMMARY
    : latestTerminalSummary;

export const serializedBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

/**
 * How many items from the end of `items` fit in `maxBytes` next to a result
 * whose other fields take `fixedBytes` (with the item array empty). Each item
 * costs its own size plus a separating comma.
 */
export function newestItemsThatFit<T>(
  items: ReadonlyArray<T>,
  fixedBytes: number,
  maxBytes: number,
  sizeOf: (item: T) => number = serializedBytes,
): number {
  let used = fixedBytes;
  let kept = 0;
  for (let index = items.length - 1; index >= 0; index--) {
    used += sizeOf(items[index]!) + 1;
    if (used > maxBytes) break;
    kept++;
  }
  return kept;
}

/** The largest n in [0, max] with fits(n), for a fits that holds up to some point. 0 when none does. */
export function largestThatFits(max: number, fits: (n: number) => boolean): number {
  let low = 0;
  let high = Math.max(0, Math.floor(max));
  if (fits(high)) return high;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** Characters of a routine's prompt a thread's list shows; the whole prompt is one call away. */
export const SCHEDULED_TASK_PROMPT_PREVIEW_CHARS = 300;

interface ListedScheduledTask {
  readonly prompt: string;
  readonly promptChars?: number | undefined;
}

/** The prompt's first characters and its full length, or the task unchanged when it is short. */
export const withPromptPreview = <T extends ListedScheduledTask>(
  task: T,
  maxChars: number = SCHEDULED_TASK_PROMPT_PREVIEW_CHARS,
): T & { readonly promptChars?: number | undefined } =>
  task.prompt.length <= maxChars
    ? task
    : { ...task, prompt: promptPreview(task.prompt, maxChars), promptChars: task.prompt.length };

/** Where a preview ends: `maxChars`, or one earlier so no surrogate pair is split. */
const previewEnd = (prompt: string, maxChars: number) => {
  const last = prompt.charCodeAt(maxChars - 1);
  return last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars;
};

/** The preview's text: the first characters, then an ellipsis. */
const promptPreview = (prompt: string, maxChars: number) =>
  `${prompt.slice(0, previewEnd(prompt, maxChars))}…`;

/** Characters on each side of the cut that tell a preview-built prompt from an edit of the whole. */
const CUT_CONTEXT_CHARS = 40;
const CUT_CONTEXT_MIN_CHARS = 16;

/**
 * Whether `candidate` was built from the shortened preview of `whole`, as
 * when an agent edits the listed prompt and sends it back. Such a prompt has
 * the text just before the cut and neither what follows it nor how the whole
 * prompt ends, whatever was changed earlier, however the ellipsis was written
 * and whatever was added after it. A prompt that would lose under 40
 * characters is not refused.
 */
export const holdsPromptPreview = (
  candidate: string,
  whole: string,
  maxChars: number = SCHEDULED_TASK_PROMPT_PREVIEW_CHARS,
): boolean => {
  if (whole.length <= maxChars) return false;
  const end = previewEnd(whole, maxChars);
  const rest = whole.slice(end);
  if (rest.length < CUT_CONTEXT_CHARS) return false;
  const preview = promptPreview(whole, maxChars);
  if (!whole.startsWith(preview) && candidate.includes(preview)) return true;
  let start = Math.max(0, end - CUT_CONTEXT_CHARS);
  const first = whole.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start++;
  const beforeCut = whole.slice(start, end).trim();
  return (
    beforeCut.length >= CUT_CONTEXT_MIN_CHARS &&
    candidate.includes(beforeCut) &&
    !candidate.includes(rest.slice(0, CUT_CONTEXT_CHARS)) &&
    !candidate.includes(whole.slice(-CUT_CONTEXT_CHARS))
  );
};

/**
 * One page of `items` from `cursor`: at most `limit` of them and no more than
 * fit `maxBytes`, but always one so paging moves on.
 */
export function pageThatFits<T>(
  items: ReadonlyArray<T>,
  options: { readonly cursor: number; readonly limit: number; readonly maxBytes: number },
): { readonly page: ReadonlyArray<T>; readonly nextCursor: number | null } {
  const rest = items.slice(options.cursor, options.cursor + options.limit);
  let used = 0;
  let kept = 0;
  for (const item of rest) {
    used += serializedBytes(item) + 1;
    if (kept > 0 && used > options.maxBytes) break;
    kept++;
  }
  const end = options.cursor + kept;
  return { page: rest.slice(0, kept), nextCursor: end < items.length ? end : null };
}

interface ThreadListRow {
  readonly environmentId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly machine?: unknown;
  readonly ownerMachineId?: string | undefined;
  readonly executionMachineId?: string | undefined;
}
interface ThreadList<R extends ThreadListRow> {
  readonly projectId: string;
  readonly members?:
    | ReadonlyArray<{ readonly environmentId: string; readonly machine?: unknown }>
    | undefined;
  readonly threads: ReadonlyArray<R>;
  readonly nextCursor: number | null;
}

/**
 * A thread list for an agent. Each row drops what the result already says:
 * its machine when `members` names it for the row's environmentId, its
 * projectId when it is the result's, and ownerMachineId and
 * executionMachineId when the thread lives and runs on the machine it is
 * listed under (`servingEnvironmentId` for a row with no environmentId). The
 * page then ends where it stops fitting `maxBytes`, and nextCursor continues
 * from there.
 */
export function compactThreadList<R extends ThreadListRow, L extends ThreadList<R>>(
  list: L,
  options: {
    readonly cursor: number;
    readonly servingEnvironmentId: string | null;
    readonly maxBytes: number;
  },
): L {
  const namedMachines = new Set(
    (list.members ?? [])
      .filter((member) => member.machine !== undefined)
      .map((member) => member.environmentId),
  );
  const rows = list.threads.map((row) => {
    const home = row.environmentId ?? options.servingEnvironmentId;
    const { machine, projectId, ownerMachineId, executionMachineId, ...rest } = row;
    const moved =
      home === null ||
      (ownerMachineId !== undefined && ownerMachineId !== home) ||
      (executionMachineId !== undefined && executionMachineId !== home);
    return {
      ...rest,
      ...(projectId === undefined || projectId === list.projectId ? {} : { projectId }),
      ...(machine === undefined ||
      (row.environmentId !== undefined && namedMachines.has(row.environmentId))
        ? {}
        : { machine }),
      ...(moved && ownerMachineId !== undefined ? { ownerMachineId } : {}),
      ...(moved && executionMachineId !== undefined ? { executionMachineId } : {}),
    } as R;
  });
  const fixedBytes = serializedBytes({ ...list, threads: [] });
  const { page, nextCursor } = pageThatFits(rows, {
    cursor: 0,
    limit: rows.length,
    maxBytes: options.maxBytes - fixedBytes,
  });
  return {
    ...list,
    threads: page,
    nextCursor: nextCursor === null ? list.nextCursor : options.cursor + nextCursor,
  };
}

interface CatalogModel {
  readonly id: string;
  readonly label: string | null;
  readonly options?: ReadonlyArray<unknown> | undefined;
  readonly paid?: boolean | undefined;
}
interface CatalogProvider<M extends CatalogModel> {
  readonly providerInstanceId: string;
  readonly models: ReadonlyArray<M>;
  readonly modelCount?: number | undefined;
}
interface Catalog<M extends CatalogModel, P extends CatalogProvider<M>> {
  readonly providers: ReadonlyArray<P>;
}
export interface CatalogDetail {
  readonly view: "compact" | "instance";
  readonly note?: string;
  readonly nextModelOffset?: number | null;
}

const COMPACT_NOTE = "Model options are omitted. Pass providerInstanceId for one instance in full.";
const CUT_NOTE =
  "Model labels and some model ids are omitted (see modelCount). Pass providerInstanceId for one instance in full.";

/**
 * The no-argument capabilities view. A catalog that fits is returned whole;
 * a larger one lists every instance with its model ids and labels but no
 * model options. A catalog too large even for that drops labels, then the
 * last model ids of the longest lists, reporting each cut instance's
 * modelCount.
 */
export function compactCatalog<
  M extends CatalogModel,
  P extends CatalogProvider<M>,
  C extends Catalog<M, P>,
>(catalog: C, maxBytes: number): C & { readonly detail?: CatalogDetail } {
  if (serializedBytes(catalog) <= maxBytes) return catalog;
  const withProviders = (providers: ReadonlyArray<P>, note: string) => ({
    ...catalog,
    providers,
    detail: { view: "compact" as const, note },
  });
  const withoutOptions = catalog.providers.map((provider) => ({
    ...provider,
    models: provider.models.map(({ options: _options, ...model }) => model as M),
  }));
  const compact = withProviders(withoutOptions, COMPACT_NOTE);
  if (serializedBytes(compact) <= maxBytes) return compact;

  const idsOnly = withoutOptions.map((provider) => ({
    ...provider,
    models: provider.models.map((model) => ({ ...model, label: null })),
  }));
  const cutTo = (target: number) => {
    let size = serializedBytes(withProviders(idsOnly, CUT_NOTE));
    const kept = idsOnly.map((provider) => provider.models.length);
    while (size > target) {
      let longest = -1;
      for (let index = 0; index < kept.length; index++)
        if (kept[index]! > 0 && (longest === -1 || kept[index]! > kept[longest]!)) longest = index;
      if (longest === -1) break;
      const provider = idsOnly[longest]!;
      kept[longest] = kept[longest]! - 1;
      size -= serializedBytes(provider.models[kept[longest]!]) + 1;
      // The first cut of an instance adds its modelCount.
      if (kept[longest] === provider.models.length - 1)
        size += `,"modelCount":${provider.models.length}`.length;
    }
    return withProviders(
      idsOnly.map((provider, index) =>
        kept[index] === provider.models.length
          ? provider
          : {
              ...provider,
              models: provider.models.slice(0, kept[index]),
              modelCount: provider.models.length,
            },
      ),
      CUT_NOTE,
    );
  };
  // The running size is an estimate (commas, ids that need escaping); measure and tighten.
  let target = maxBytes;
  let cut = cutTo(target);
  for (let over = serializedBytes(cut) - maxBytes; over > 0 && target > 0;) {
    target -= over;
    cut = cutTo(target);
    over = serializedBytes(cut) - maxBytes;
  }
  return cut;
}

/**
 * One instance in full, models from `modelOffset` while they fit, and the
 * offset of the next page. At least one model is returned so paging moves on.
 */
export function instanceCatalog<
  M extends CatalogModel,
  P extends CatalogProvider<M>,
  C extends Catalog<M, P>,
>(
  catalog: C,
  providerInstanceId: string,
  modelOffset: number,
  maxBytes: number,
): (C & { readonly detail: CatalogDetail }) | undefined {
  const provider = catalog.providers.find(
    (candidate) => candidate.providerInstanceId === providerInstanceId,
  );
  if (provider === undefined) return undefined;
  const rest = provider.models.slice(modelOffset);
  const shell = {
    ...catalog,
    providers: [{ ...provider, models: [], modelCount: provider.models.length }],
    detail: { view: "instance" as const, nextModelOffset: provider.models.length },
  };
  let used = serializedBytes(shell);
  let kept = 0;
  for (const model of rest) {
    used += serializedBytes(model) + 1;
    if (kept > 0 && used > maxBytes) break;
    kept++;
  }
  const next = modelOffset + kept < provider.models.length ? modelOffset + kept : null;
  return {
    ...catalog,
    providers: [
      {
        ...provider,
        models: rest.slice(0, kept),
        ...(next === null && modelOffset === 0 ? {} : { modelCount: provider.models.length }),
      },
    ],
    detail: { view: "instance", nextModelOffset: next },
  };
}
