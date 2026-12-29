// The `stored` scenario of typing-latency.mjs: the browser's storage already holds many
// saved drafts and a long draft edit log when the app loads, so saving drafts while
// typing costs what it costs on a machine that has been used for months.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// The names and format version the draft store used when this harness was written; the
// measured build's own sources win when they are there.
const FALLBACK = {
  draftKey: "studio:composer-drafts:v1",
  editLogKey: "studio:composer-draft-edits:v1",
  version: 9,
};

/**
 * The draft store's localStorage key and persisted version, and the edit log's key, read
 * from the sources next to a server entry (`<root>/apps/server/dist/bin.mjs`). Both keys
 * pass through accountScopedName, which adds nothing in a fresh browser profile (no
 * saved accounts), so the plain names are the ones the page uses; the check after load
 * proves it.
 */
export function storedDraftNames(serverEntry) {
  const root = NodePath.resolve(serverEntry, "../../../..");
  const source = (relative) => {
    try {
      return NodeFS.readFileSync(NodePath.join(root, relative), "utf8");
    } catch {
      return "";
    }
  };
  const store = source("apps/web/src/composerDraftStore.ts");
  const bindings = source("apps/web/src/lib/durableComposerDraftBindings.ts");
  const draftKey = store.match(/COMPOSER_DRAFT_STORAGE_KEY = accountScopedName\("([^"]+)"\)/)?.[1];
  const version = store.match(/COMPOSER_DRAFT_STORAGE_VERSION = (\d+)/)?.[1];
  const editLogKey = bindings.match(/EDIT_LOG_STORAGE_KEY = accountScopedName\("([^"]+)"\)/)?.[1];
  return {
    draftKey: draftKey ?? FALLBACK.draftKey,
    editLogKey: editLogKey ?? FALLBACK.editLogKey,
    version: version === undefined ? FALLBACK.version : Number(version),
    fromSource: draftKey !== undefined && version !== undefined && editLogKey !== undefined,
  };
}

/** The server's environment id: the first half of every draft key for its threads. */
export async function environmentIdOf(origin) {
  const response = await fetch(`${origin}/.well-known/studio/environment`, {
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json();
  if (typeof body?.environmentId !== "string") throw new Error("no environmentId in descriptor");
  return body.environmentId;
}

/**
 * What localStorage holds now: seeded drafts still saved, the typed thread's draft (the
 * store rewrote the whole entry since load), edit log entries and the entry's size.
 */
export async function readStoredDrafts(page, { draftKey, editLogKey, typedKey }) {
  return page.evaluate(
    ({ draftKey, editLogKey, typedKey }) => {
      const raw = localStorage.getItem(draftKey);
      const parsed = raw === null ? null : JSON.parse(raw);
      const drafts = parsed?.state?.draftsByThreadKey ?? {};
      const log = JSON.parse(localStorage.getItem(editLogKey) ?? "{}");
      return {
        drafts_kept: Object.keys(drafts).filter((key) => key.includes(":bench-stored-thread-"))
          .length,
        typed_prompt: drafts[typedKey]?.prompt ?? null,
        edit_log_entries: Object.keys(log).length,
        draft_bytes: raw?.length ?? 0,
        seed_error: window.__tyStoredSeedError ?? null,
      };
    },
    { draftKey, editLogKey, typedKey },
  );
}
