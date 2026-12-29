import { renderRich } from "../../i18n/rich";
import { useTx } from "../../i18n";
import { scopeProjectRef } from "@specweave-studio/client-runtime/environment";
import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import type {
  EnvironmentId,
  FolderCopyChoice,
  FolderCopyOffer,
  FolderCopySourceSummary,
  FolderCopyStatus,
  FolderCopyUndoResult,
  ProjectId,
} from "@specweave-studio/contracts";
import { useEffect, useRef, useState } from "react";

import { randomUUID } from "~/lib/utils";
import { waitForProject } from "~/state/entities";
import {
  applyCopy,
  cancelCopy,
  clearPendingConsolidation,
  copyApplied,
  type CopyCommands,
  isAbort,
  isTransient,
  messageOf,
  pollCopy,
  unwrap,
  useLinkCommands,
  withoutDivergedTakeTheirs,
  writePendingConsolidation,
} from "~/studio/addToMachineCopy";
import { formatBytes } from "~/studio/folderCopy";
import { invalidateProjectCopyCaches } from "~/studio/projectCopiesState";
import { linkSide, recordLinkOutcome } from "~/studio/linkRefusals";
import { linkCopyAsWorkers, projectLink, unlinkUndoneCopy } from "~/studio/projectLink";
import { useAtomCommand } from "~/state/use-atom-command";
import { CopyPlanPreview, CopyProgress, CopyUndoPreview } from "../studio/HandoffCopyPreview";
import { HandoffSecretsStep } from "../studio/HandoffSecretsStep";
import { receivableSecretFiles } from "../studio/handoffCopySecrets";
import { ProjectLinkDialog } from "../studio/ProjectLinkDialog";
import { Button } from "../ui/button";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";

type Link =
  | { readonly status: "linking" | "linked" }
  | { readonly status: "review"; readonly reason: string };

/**
 * AC-06: the destination already has a checkout of this repository. The copy brings
 * the source's work into it (fast-forward when behind, theirs kept aside when
 * diverged, conflicts decided here), then links it as a worker copy (or keeps an
 * existing link intact when opened from Compare all files). Undoable.
 */
export function AddToMachineConsolidate(props: {
  readonly source: EnvironmentProject;
  readonly sourceName: string;
  readonly destinationEnvironmentId: EnvironmentId;
  readonly destName: string;
  readonly offer: FolderCopyOffer;
  readonly summary: FolderCopySourceSummary;
  readonly initialStatus: FolderCopyStatus;
  readonly secrets: ReadonlyArray<string>;
  /** True when opened from Compare all files on an already-linked copy (skip relinking). */
  readonly alreadyLinked?: boolean;
  /** Destination project ID when already linked (used for completion callbacks/cache invalidation). */
  readonly existingProjectId?: ProjectId;
  /** True when secrets selection happens inside this review step rather than in Setup (AC-07). */
  readonly selectSecrets?: boolean;
  readonly homeSupported?: boolean;
  readonly secretsLocked?: string | null;
  readonly commands: CopyCommands;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onApplied: () => void;
  readonly onLinked: (projectId: ProjectId) => void;
  readonly onUndone: () => void;
  readonly onCancelled: () => void;
  readonly onClose: () => void;
}) {
  const tx = useTx();
  const { source, destinationEnvironmentId: destination, destName, sourceName, commands } = props;
  const alreadyLinked = props.alreadyLinked === true;
  const operationId = props.offer.operationId;
  const linkCommands = useLinkCommands();
  const unlink = useAtomCommand(projectLink.unlink, { reportFailure: false });
  const [copy, setCopy] = useState(props.initialStatus);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<Link | null>(null);
  const [undoPreview, setUndoPreview] = useState<FolderCopyUndoResult | null>(null);
  const [linkDialog, setLinkDialog] = useState(false);
  // AC-07: when selecting secrets inline during file comparison, checked by default when allowed.
  const [includeSecrets, setIncludeSecrets] = useState(true);
  const [secretsOut, setSecretsOut] = useState<ReadonlyArray<string>>([]);
  const abortRef = useRef<AbortController | null>(null);
  const { onBusyChange } = props;

  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    return () => controller.abort();
  }, []);
  useEffect(() => onBusyChange(busy), [busy, onBusyChange]);

  const secretCandidates = receivableSecretFiles(
    props.summary.secretFiles,
    props.homeSupported === true,
  ).map((file) => file.path);
  const secretsIncluded = includeSecrets && !props.secretsLocked;
  const secrets = props.selectSecrets
    ? secretsIncluded
      ? secretCandidates.filter((path) => !secretsOut.includes(path))
      : []
    : props.secrets.filter((path) => props.summary.secretFiles.some((file) => file.path === path));

  const run = async (work: (signal: AbortSignal | undefined) => Promise<void>) => {
    setBusy(true);
    setError(null);
    const signal = abortRef.current?.signal;
    try {
      await work(signal);
    } catch (cause) {
      if (!isAbort(cause) && !signal?.aborted) setError(messageOf(cause));
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  };

  const decide = (input: {
    readonly decisions?: Readonly<Record<string, FolderCopyChoice>>;
    readonly clone?: ReadonlyArray<string>;
  }) =>
    run(async (signal) => {
      unwrap(
        await commands.decide({ environmentId: destination, input: { operationId, ...input } }),
      );
      setCopy(await pollCopy(commands, destination, operationId, signal ? { signal } : {}));
    });

  const linkCopy = async (projectId: ProjectId) => {
    setLink({ status: "linking" });
    const outcome = await linkCopyAsWorkers(linkCommands, {
      kept: { environmentId: source.environmentId, projectId: source.id },
      joining: { environmentId: destination, projectId },
      keptLabel: sourceName,
      joiningLabel: destName,
      newOperationId: randomUUID,
    }).then(
      (settled) => {
        // Linked, or left to the person: the next app start must not link it on its own.
        clearPendingConsolidation(operationId);
        return settled;
      },
      (cause: unknown) => {
        if (!isTransient(cause)) clearPendingConsolidation(operationId);
        return { status: "review" as const, reason: messageOf(cause, "Linking stopped.") };
      },
    );
    if (outcome.status === "linked") {
      // The menu selects the project next, so it must be in the store first.
      await waitForProject(scopeProjectRef(destination, projectId), 10_000).catch(() => null);
    }
    // The machine menu says why beside Link after this dialog is closed.
    recordLinkOutcome(
      linkSide({ environmentId: source.environmentId, projectId: source.id }),
      linkSide({ environmentId: destination, projectId }),
      outcome,
    );
    setLink(outcome);
    if (outcome.status === "linked") props.onLinked(projectId);
  };

  const apply = () =>
    run(async (signal) => {
      // Stored first: a tab closed after Apply leaves the link to AddToMachineJobRunner.
      if (!alreadyLinked) {
        writePendingConsolidation({
          operationId,
          source: { environmentId: source.environmentId, projectId: source.id },
          destinationEnvironmentId: destination,
        });
      }
      let next: FolderCopyStatus;
      try {
        next = await applyCopy(commands, {
          sourceEnvironmentId: source.environmentId,
          destinationEnvironmentId: destination,
          destinationLabel: destName,
          sourceLabel: sourceName,
          operationId,
          secrets,
          previewRevision: copy?.previewRevision,
          onStatus: setCopy,
          ...(signal ? { signal } : {}),
        });
      } catch (cause) {
        if (!alreadyLinked && !isTransient(cause)) clearPendingConsolidation(operationId);
        throw cause;
      }
      setCopy(next);
      if (!alreadyLinked && (next.state === "failed" || next.state === "cancelled"))
        clearPendingConsolidation(operationId);
      if (next.state === "applied") props.onApplied();
      if (copyApplied(next)) {
        if (alreadyLinked) {
          const targetProjectId = next.projectId ?? props.existingProjectId;
          invalidateProjectCopyCaches({
            sourceEnvironmentId: source.environmentId,
            sourceProjectId: source.id,
            destinationEnvironmentId: destination,
            destinationProjectId: targetProjectId ?? null,
          });
          if (targetProjectId) props.onLinked(targetProjectId);
        } else if (next.projectId) {
          await linkCopy(next.projectId);
        }
      }
    });

  const stop = () =>
    run(async () => {
      await cancelCopy(commands, {
        sourceEnvironmentId: source.environmentId,
        destinationEnvironmentId: destination,
        operationId,
        reason: "The copy was cancelled before Apply.",
      });
      if (!alreadyLinked) clearPendingConsolidation(operationId);
      props.onCancelled();
    });

  const undoCopy = (force: boolean, previewOnly: boolean) =>
    run(async () => {
      const result = unwrap(
        await commands.undo({
          environmentId: destination,
          input: { operationId, preview: previewOnly, force },
        }),
      );
      if (previewOnly) {
        setCopy(result.status);
        setUndoPreview(result);
        return;
      }
      setUndoPreview(null);
      if (!result.undone) {
        setCopy(result.status);
        throw new Error(result.problems.join(" ") || "Undo did not finish.");
      }
      if (!alreadyLinked) clearPendingConsolidation(operationId);
      // AC-06: when this consolidation created the link, Undo takes it back too;
      // an already-linked copy compared in place keeps its existing link intact.
      if (!alreadyLinked && link?.status === "linked" && copy.projectId) {
        try {
          await unlinkUndoneCopy(
            { preview: linkCommands.preview, unlink },
            {
              kept: { environmentId: source.environmentId, projectId: source.id },
              joining: { environmentId: destination, projectId: copy.projectId },
              newOperationId: randomUUID,
            },
          );
        } catch (cause) {
          setCopy(result.status);
          props.onUndone();
          throw new Error(
            `The folder is restored, but ${destName} is still linked. Unlink it in the project's Machines settings. ${messageOf(cause, "")}`.trim(),
          );
        }
        setLink(null);
      }
      invalidateProjectCopyCaches({
        sourceEnvironmentId: source.environmentId,
        sourceProjectId: source.id,
        destinationEnvironmentId: destination,
        destinationProjectId: copy.projectId ?? props.existingProjectId ?? null,
      });
      setCopy(result.status);
      props.onUndone();
    });

  const preview = withoutDivergedTakeTheirs(copy);
  const applied = copyApplied(copy);
  const failed = copy.state === "failed" || copy.state === "cancelled";
  const reviewing = copy.state === "previewed";

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {renderRich(
            tx(
              alreadyLinked
                ? "Compare and apply on {destName}"
                : "Link and consolidate on {destName}",
            ),
            { destName: destName },
          )}
        </DialogTitle>
        <DialogDescription>
          {renderRich(
            tx(
              alreadyLinked
                ? "{targetFolder} on {destName} is already linked. Review what comes over from {sourceName}; nothing there is overwritten without your choice."
                : "{targetFolder} on {destName} already has this repository. Review what comes over from {sourceName}; nothing there is overwritten without your choice.",
            ),
            { targetFolder: copy.targetFolder, destName: destName, sourceName: sourceName },
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4" data-slot="add-consolidate-review" data-state={copy.state}>
          {reviewing && (
            <>
              <CopyPlanPreview
                status={preview}
                disabled={busy}
                machines={{ here: destName, source: sourceName }}
                rootLabel={props.offer.title}
                onDecide={(decisions) => void decide({ decisions })}
                onClone={(rowId, on) =>
                  void decide({
                    clone: on
                      ? [...copy.rows.filter((row) => row.clone).map((row) => row.id), rowId]
                      : copy.rows
                          .filter((row) => row.clone && row.id !== rowId)
                          .map((row) => row.id),
                  })
                }
              />
              {copy.disk && (
                <p role="alert" className="text-sm text-destructive-foreground">
                  {renderRich(tx("{destName} needs {value} free for this copy and has {value2}."), {
                    destName: destName,
                    value: formatBytes(copy.disk.needed),
                    value2: formatBytes(copy.disk.free),
                  })}
                </p>
              )}
              {props.selectSecrets ? (
                <HandoffSecretsStep
                  files={props.summary.secretFiles}
                  {...(props.summary.secretHints ? { hints: props.summary.secretHints } : {})}
                  selected={secrets}
                  included={secretsIncluded}
                  locked={props.secretsLocked ?? null}
                  sourceLabel={sourceName}
                  targetLabel={destName}
                  homeSupported={props.homeSupported === true}
                  disabled={busy}
                  onChange={(included, paths) => {
                    setIncludeSecrets(included);
                    if (included) {
                      setSecretsOut([
                        ...secretsOut.filter((path) => !secretCandidates.includes(path)),
                        ...secretCandidates.filter((path) => !paths.includes(path)),
                      ]);
                    }
                  }}
                />
              ) : (
                secrets.length > 0 && (
                  <p className="wrap-anywhere text-muted-foreground text-xs">
                    {renderRich(tx("Secret files to send: {value}"), { value: secrets.join(", ") })}
                  </p>
                )
              )}
            </>
          )}

          {!reviewing && !applied && !failed && copy.state !== "undone" && (
            <CopyProgress status={copy} sourceLabel={sourceName} targetLabel={destName} />
          )}

          {failed && (
            <p role="alert" className="wrap-anywhere text-sm text-destructive-foreground">
              {copy.error?.message ?? tx("The copy stopped.")}
              {copy.failedStep !== "applying" && copy.failedStep !== "applied"
                ? ` Nothing in ${copy.targetFolder} changed.`
                : ""}
            </p>
          )}

          {applied && (
            <div className="space-y-3 text-sm" data-slot="add-consolidate-done">
              <p
                className="wrap-anywhere"
                role={link?.status === "review" ? "alert" : "status"}
                data-slot="copy-link"
              >
                {alreadyLinked
                  ? tx("Applied changes to {folder} on {target}.", {
                      folder: copy.targetFolder,
                      target: destName,
                    })
                  : link?.status === "linking"
                    ? tx("Linking {target}…", { target: destName })
                    : link?.status === "linked"
                      ? tx("Linked: {source} can start work on {target}, in {folder}.", {
                          source: sourceName,
                          target: destName,
                          folder: copy.targetFolder,
                        })
                      : link?.status === "review"
                        ? `The files are in place. Not linked yet. ${link.reason}`
                        : `The files are in ${copy.targetFolder} on ${destName}.`}
              </p>
              {copy.checks.some((check) => !check.ok) && (
                <ul className="space-y-1 text-xs">
                  {copy.checks
                    .filter((check) => !check.ok)
                    .map((check) => (
                      <li key={check.repo} className="wrap-anywhere">
                        {check.repo}: {check.problems.join(" ")}
                      </li>
                    ))}
                </ul>
              )}
              {copy.secrets && copy.secrets.length > 0 && (
                <ul className="space-y-1 text-xs" aria-label={tx("Secret files sent")}>
                  {copy.secrets.map((secret) => (
                    <li key={secret.path} className="wrap-anywhere">
                      <span className="font-mono">{secret.writtenAs}</span>
                      {secret.state === "beside"
                        ? ` was written beside ${secret.path}, which differs on ${destName}.`
                        : secret.state === "unchanged"
                          ? tx(" was already the same.")
                          : tx(" is in place, readable only by you.")}
                    </li>
                  ))}
                </ul>
              )}
              {undoPreview && <CopyUndoPreview result={undoPreview} />}
            </div>
          )}

          {copy.state === "undone" && (
            <p role="status" className="text-sm">
              {renderRich(
                tx(
                  alreadyLinked || link?.status === "linked"
                    ? "{targetFolder} on {destName} is back to how it was before the copy."
                    : "{targetFolder} on {destName} is back to how it was before the copy, and not linked to {sourceName}.",
                ),
                {
                  targetFolder: copy.targetFolder,
                  destName: destName,
                  sourceName: sourceName,
                },
              )}
            </p>
          )}

          {error && (
            <p role="alert" className="wrap-anywhere text-sm text-destructive-foreground">
              {error}
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare" buttonOrder="source">
        {reviewing && (
          <>
            <Button variant="outline" disabled={busy} onClick={() => void stop()}>
              {tx("Cancel copy")}
            </Button>
            <Button
              disabled={busy || (copy.totals?.decisionsNeeded ?? 1) > 0}
              onClick={() => void apply()}
            >
              {tx(alreadyLinked ? "Apply" : "Apply and link")}
            </Button>
          </>
        )}
        {failed && (
          <Button variant="outline" disabled={busy} onClick={() => void stop()}>
            {tx("Back")}
          </Button>
        )}
        {applied &&
          copy.backupsDiscardedAt === undefined &&
          (undoPreview ? (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void undoCopy(undoPreview.edited > 0, false)}
            >
              {undoPreview.edited > 0
                ? tx("Undo and keep edited files aside")
                : tx("Undo the copy")}
            </Button>
          ) : (
            <Button variant="outline" disabled={busy} onClick={() => void undoCopy(false, true)}>
              {tx("Undo…")}
            </Button>
          ))}
        {!alreadyLinked && applied && link?.status === "review" && (
          <Button variant="outline" disabled={busy} onClick={() => setLinkDialog(true)}>
            {tx("Link…")}
          </Button>
        )}
        {(applied || copy.state === "undone") && (
          <Button disabled={busy} onClick={props.onClose}>
            {tx("Done")}
          </Button>
        )}
      </DialogFooter>
      {!alreadyLinked && linkDialog && copy.projectId && (
        <ProjectLinkDialog
          open
          onOpenChange={(open) => !open && setLinkDialog(false)}
          project={source}
          initialCandidate={{ environmentId: destination, projectId: copy.projectId }}
          initialKept="here"
          autoReview
          onLinked={() => {
            clearPendingConsolidation(operationId);
            setLink({ status: "linked" });
            if (copy.projectId) props.onLinked(copy.projectId);
          }}
        />
      )}
    </>
  );
}
