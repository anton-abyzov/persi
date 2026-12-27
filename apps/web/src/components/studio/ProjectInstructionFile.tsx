import { useAtomValue } from "@effect/atom-react";
import {
  INSTRUCTION_DRAFT_MAX_RULES,
  INSTRUCTION_RULE_MAX_LENGTH,
  type EnvironmentId,
  type InstructionFileLock,
  type InstructionFileReason,
  type InstructionRuleRisk,
  type ProjectId,
  type ProjectInstructionFile as InstructionFile,
  type ProjectInstructionFileDraft,
} from "@specweave-studio/contracts";
import { squashAtomCommandFailure } from "@specweave-studio/client-runtime/state/runtime";
import { useCallback, useEffect, useRef, useState } from "react";

import { useAbortableAtomCommand, useAtomCommand } from "../../state/use-atom-command";
import { projectWorkspace } from "../../studio/projectWorkspace";

/** Why this file is the one written, in a sentence after its name. */
export const INSTRUCTION_FILE_REASONS: Readonly<Record<InstructionFileReason, string>> = {
  agents_exists: "is at the project root.",
  none_exists: "does not exist yet. Saving creates it at the project root.",
  claude_only: "is the project's only instruction file, so it is edited in place.",
  claude_imports_agents: "is edited because CLAUDE.md only imports it.",
};

const LOCKS: Readonly<Record<InstructionFileLock, string>> = {
  link_outside: "It is a link that leads outside the project folder, so it is not edited here.",
  too_large: "It is larger than 512 KiB, so it is not edited here.",
  not_text: "It is not UTF-8 text, so it is not edited here.",
  unreadable: "It could not be read.",
};

export const INSTRUCTION_RISK_LABELS: Readonly<Record<InstructionRuleRisk, string>> = {
  permission: "grants a permission",
  credential: "names a credential",
  network: "names a host or a network command",
  skips_check: "skips a check or a review",
  import: "imports another file",
};

/** One drafted or added line. `id` is set only for lines the draft gave. */
interface DraftRow {
  readonly key: string;
  readonly id: string | null;
  readonly text: string;
  readonly source: string | null;
}

/** A rule as it is written: one line, no list marker. */
export function oneLine(text: string): string {
  return text
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^[-*+]\s+/u, "");
}

/** The file text a draft list saves as: one `- ` line per non-empty rule. */
export function draftRowsToText(rows: ReadonlyArray<{ readonly text: string }>): string {
  const lines = rows.map((row) => oneLine(row.text)).filter((line) => line.length > 0);
  return lines.length === 0 ? "" : `${lines.map((line) => `- ${line}`).join("\n")}\n`;
}

const failureMessage = (result: { readonly _tag: "Failure" }, fallback: string) => {
  const failure = squashAtomCommandFailure(result as never);
  return failure instanceof Error ? failure.message : fallback;
};
const isConflict = (result: { readonly _tag: "Failure" }) => {
  const failure = squashAtomCommandFailure(result as never) as { readonly code?: unknown } | null;
  return typeof failure === "object" && failure !== null && failure.code === "conflict";
};

let rowCounter = 0;
const nextKey = () => `row-${++rowCounter}`;

export function ProjectInstructionFile({
  environmentId,
  projectId,
  disabled,
  onDirtyChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** The dialog is busy or the project cannot be changed now. */
  readonly disabled: boolean;
  readonly onDirtyChange: (dirty: boolean) => void;
}) {
  const read = useAtomCommand(projectWorkspace.instructionFileRead, { reportFailure: false });
  const save = useAtomCommand(projectWorkspace.instructionFileSave, { reportFailure: false });
  const draftCall = useAbortableAtomCommand(projectWorkspace.instructionFileDraft, {
    reportFailure: false,
  });
  const canSave = useAtomValue(projectWorkspace.instructionFileSave.permissionAtom(environmentId));
  const canDraft = useAtomValue(
    projectWorkspace.instructionFileDraft.permissionAtom(environmentId),
  );

  const [file, setFile] = useState<InstructionFile | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [draft, setDraft] = useState<{
    readonly rows: ReadonlyArray<DraftRow>;
    readonly result: ProjectInstructionFileDraft;
  } | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<InstructionFile | null>(null);
  const [saved, setSaved] = useState(false);
  const stop = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    const result = await read({ environmentId, input: { projectId } });
    if (result._tag === "Failure") {
      setLoadError(failureMessage(result, "The instruction file could not be read."));
      return null;
    }
    return result.value;
  }, [environmentId, projectId, read]);

  useEffect(() => {
    let current = true;
    void load().then((value) => {
      if (!current || value === null) return;
      setFile(value);
      setText(value.contents);
    });
    return () => {
      current = false;
      stop.current?.abort();
    };
  }, [load]);

  const dirty = file !== null && (draft !== null || text !== file.contents);
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  const empty =
    file !== null &&
    file.locked === null &&
    file.contents.trim().length === 0 &&
    text.trim().length === 0;
  const busy = disabled || saving || drafting;

  async function startDraft() {
    if (drafting) return;
    const controller = new AbortController();
    stop.current = controller;
    setDrafting(true);
    setError(null);
    setSaved(false);
    const result = await draftCall({ environmentId, input: { projectId } }, controller.signal);
    // A stopped call that ends late must not touch the call started after it.
    if (controller.signal.aborted) return;
    if (stop.current === controller) stop.current = null;
    setDrafting(false);
    if (result._tag === "Failure") {
      setError(failureMessage(result, "The draft could not be written."));
      return;
    }
    setDraft({
      result: result.value,
      rows: result.value.rules.map((rule) => ({
        key: nextKey(),
        id: rule.id,
        text: rule.text,
        source: rule.source,
      })),
    });
  }

  async function write(contents: string, expectedHash: string | null) {
    if (file === null) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    const draftedRules =
      draft?.rows.flatMap((row) =>
        row.id === null || oneLine(row.text).length === 0
          ? []
          : [{ id: row.id, text: oneLine(row.text) }],
      ) ?? [];
    const result = await save({
      environmentId,
      input: {
        projectId,
        name: file.name,
        contents,
        expectedHash,
        ...(draftedRules.length > 0 ? { draftedRules } : {}),
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      if (isConflict(result)) {
        // Shown beside the person's text, which stays as it is.
        const latest = await load();
        setConflict(latest);
        return;
      }
      setError(failureMessage(result, "The instruction file could not be saved."));
      return;
    }
    setFile(result.value);
    setText(result.value.contents);
    setDraft(null);
    setConflict(null);
    setSaved(true);
  }

  const contentsToSave = draft === null ? text : draftRowsToText(draft.rows);

  function loadFromDisk() {
    if (conflict === null) return;
    setFile(conflict);
    setText(conflict.contents);
    setDraft(null);
    setConflict(null);
    setError(null);
  }

  /** Drops the person's text. After a conflict that means the file as it is on disk now. */
  function discard() {
    if (conflict !== null) return loadFromDisk();
    if (file !== null) setText(file.contents);
    setDraft(null);
  }

  function updateRow(key: string, value: string) {
    setDraft((current) =>
      current === null
        ? current
        : {
            ...current,
            rows: current.rows.map((row) =>
              row.key === key ? { ...row, text: value.replace(/\r?\n/gu, " ") } : row,
            ),
          },
    );
  }

  return (
    <section
      className="project-settings-section"
      data-settings-section="repository-instruction-file"
    >
      <h2>Repository instruction file</h2>
      <p className="project-muted">
        A file in this project's repository that agent tools read when they open the folder: Codex,
        Claude Code, Copilot, Gemini and others. Saving writes it on the project's machine and
        commits nothing; the change shows with the folder's other changes. Project instructions
        below are different: text only Persi adds to its own threads.
      </p>
      {loadError && (
        <div role="alert" className="project-notice">
          <p>{loadError}</p>
          <button
            className="project-control"
            disabled={busy}
            onClick={() =>
              void load().then((value) => {
                if (value === null) return;
                setFile(value);
                setText(value.contents);
              })
            }
          >
            Read again
          </button>
        </div>
      )}
      {file === null && !loadError && (
        <p className="project-muted" aria-busy="true">
          Reading the instruction file…
        </p>
      )}
      {file !== null && (
        <div className="mt-3 flex flex-col gap-3">
          <p className="text-compact" data-testid="instruction-file-name">
            <code className="font-mono">{file.name}</code> {INSTRUCTION_FILE_REASONS[file.reason]}
          </p>
          {file.locked !== null ? (
            <p className="project-muted" role="status">
              {LOCKS[file.locked]}
            </p>
          ) : draft === null ? (
            <>
              <textarea
                aria-label={`Contents of ${file.name}`}
                className="font-mono"
                rows={8}
                value={text}
                disabled={busy || !canSave}
                onChange={(event) => {
                  setText(event.target.value);
                  setSaved(false);
                }}
              />
              {file.ruleSources.length > 0 && (
                <div>
                  <h3 className="project-section-title">Where drafted rules came from</h3>
                  <ul className="flex flex-col gap-1 text-xs">
                    {file.ruleSources.map((rule) => (
                      <li key={rule.text}>
                        <span>{rule.text}</span>{" "}
                        <span
                          className={
                            rule.state === "gone"
                              ? "text-warning-foreground"
                              : "text-muted-foreground"
                          }
                        >
                          {rule.state === "found" ? "From " : "Source line no longer found in "}
                          <code className="font-mono">{rule.source}</code>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          ) : (
            <div data-testid="instruction-draft" className="flex flex-col gap-2">
              <h3 className="project-section-title">
                Draft from {draft.result.sampledFiles}{" "}
                {draft.result.sampledFiles === 1 ? "file" : "files"}{" "}
                <span>by {draft.result.model}</span>
              </h3>
              <p className="project-muted">
                Check each line and its source. Nothing is written until you press Save.
              </p>
              {draft.rows.length === 0 && (
                <p className="project-muted">No line is left. Add one, or discard the draft.</p>
              )}
              <ol className="flex flex-col gap-2">
                {draft.rows.map((row, index) => (
                  <li key={row.key} className="flex flex-col gap-1">
                    <div className="flex items-center gap-2">
                      <input
                        className="min-w-0 flex-1"
                        aria-label={`Rule ${index + 1}`}
                        maxLength={INSTRUCTION_RULE_MAX_LENGTH}
                        value={row.text}
                        disabled={busy}
                        onChange={(event) => updateRow(row.key, event.target.value)}
                      />
                      <button
                        className="project-control"
                        aria-label={`Remove rule ${index + 1}`}
                        disabled={busy}
                        onClick={() =>
                          setDraft((current) =>
                            current === null
                              ? current
                              : {
                                  ...current,
                                  rows: current.rows.filter((item) => item.key !== row.key),
                                },
                          )
                        }
                      >
                        Remove
                      </button>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {row.source === null ? (
                        "Added by you"
                      ) : (
                        <>
                          From <code className="font-mono">{row.source}</code>
                        </>
                      )}
                    </span>
                  </li>
                ))}
              </ol>
              <button
                className="project-control"
                disabled={busy || draft.rows.length >= INSTRUCTION_DRAFT_MAX_RULES * 2}
                onClick={() =>
                  setDraft((current) =>
                    current === null
                      ? current
                      : {
                          ...current,
                          rows: [
                            ...current.rows,
                            { key: nextKey(), id: null, text: "", source: null },
                          ],
                        },
                  )
                }
              >
                Add a line
              </button>
              {draft.result.leftOut.length > 0 && (
                <div className="project-notice" role="status">
                  <p>
                    {draft.result.leftOut.length === 1
                      ? "1 drafted line was left out because it could widen what agents may do:"
                      : `${draft.result.leftOut.length} drafted lines were left out because they could widen what agents may do:`}
                  </p>
                  <ul className="text-xs">
                    {draft.result.leftOut.map((line) => (
                      <li key={line.text}>
                        “{line.text}” ({INSTRUCTION_RISK_LABELS[line.reason]})
                      </li>
                    ))}
                  </ul>
                  <p className="project-muted">Type one in yourself if you mean it.</p>
                </div>
              )}
            </div>
          )}
          {drafting && (
            <div className="project-notice" role="status" aria-busy="true">
              <p>
                Reading this folder's README, manifests and settings, then asking the project's
                model…
              </p>
              <button
                className="project-control"
                onClick={() => {
                  stop.current?.abort();
                  stop.current = null;
                  setDrafting(false);
                }}
              >
                Stop
              </button>
            </div>
          )}
          {conflict !== null && (
            <div role="alert" className="project-notice">
              <p>
                {file.name} changed on disk since it was read. Nothing was written, and your text is
                still here.
              </p>
              <div className="project-actions">
                <button className="project-control" disabled={saving} onClick={loadFromDisk}>
                  Load the file from disk
                </button>
                <button
                  className="project-control project-danger"
                  disabled={
                    saving || !canSave || conflict.name !== file.name || conflict.locked !== null
                  }
                  onClick={() => void write(contentsToSave, conflict.hash)}
                >
                  Save my text over it
                </button>
              </div>
            </div>
          )}
          {error && (
            <p className="project-field-error" role="alert">
              {error}
            </p>
          )}
          {saved && (
            <p className="project-muted" role="status">
              Saved {file.name}. New threads read it when they start; threads already running read
              it again only if their tool reloads instructions.
            </p>
          )}
          {file.locked === null && (
            <div className="project-actions">
              <button
                className="project-control project-primary"
                disabled={busy || !canSave || !dirty || conflict !== null}
                onClick={() => void write(contentsToSave, file.hash)}
              >
                Save {file.name}
              </button>
              {draft !== null ? (
                <button className="project-control" disabled={busy} onClick={discard}>
                  Discard draft
                </button>
              ) : (
                dirty && (
                  <button className="project-control" disabled={busy} onClick={discard}>
                    Discard changes
                  </button>
                )
              )}
              {empty && draft === null && (
                <button
                  className="project-control"
                  disabled={busy || !canDraft}
                  onClick={() => void startDraft()}
                >
                  Draft for me
                </button>
              )}
            </div>
          )}
          {file.locked === null && !canSave && (
            <p className="project-muted" role="status">
              Saving needs permission to change files on the project's machine.
            </p>
          )}
          {empty && draft === null && !canDraft && (
            <p className="project-muted" role="status">
              A draft needs permission to read files and run work on the project's machine.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
