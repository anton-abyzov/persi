import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import {
  logicalProjectTitle,
  type ProjectCopyCandidate,
  type ProjectId,
} from "@specweave-studio/contracts";
import type { ExistingCopy } from "@specweave-studio/shared/existingCopy";
import { useRef, useState } from "react";

import { useTx } from "../../i18n";
import type { MachineCopy } from "../../studio/addToMachine";
import {
  machineSyncWords,
  type MachineSyncFact,
  type MachineSyncStatus,
} from "../../studio/machineRowState";
import {
  compareCopyWithSource,
  invalidateProjectCopyCaches,
} from "../../studio/projectCopiesState";
import { ProjectLinkDialog, type ProjectLinkTarget } from "../studio/ProjectLinkDialog";
import { Button } from "../ui/button";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { BreakablePath } from "./ExistingProjectCopy";

/** Minimal registered-project shape needed to display, open, or link an existing destination copy. */
export type RegisteredCopyItem = Pick<
  MachineCopy,
  "id" | "environmentId" | "title" | "workspaceRoot"
> & {
  readonly workspaceSettings?:
    | {
        readonly logicalProject?:
          | {
              readonly id: string;
              readonly title: string;
            }
          | undefined;
      }
    | undefined;
};

const SYNC_TONE_CLASS: Record<MachineSyncFact["tone"], string> = {
  same: "border-success/40 text-success-foreground",
  differs: "border-border text-foreground",
  limited: "border-warning/40 bg-warning/10 text-warning-foreground",
  unknown: "border-border text-muted-foreground",
};

/**
 * Add to another machine, when that machine already has the project: link the copy
 * that is there (or open it / review differences when it is already linked). The link
 * is always reviewed in ProjectLinkDialog. Another project there needs
 * "Add as a separate project".
 */
export function AddToMachineCopies(props: {
  readonly source: EnvironmentProject;
  readonly sourceName: string;
  readonly destName: string;
  readonly title: string;
  readonly found: ExistingCopy<RegisteredCopyItem>;
  /** Why these machines cannot link now, or null. */
  readonly linkProblem: string | null;
  /** Optional error from an action such as Compare all files. */
  readonly error?: string | null;
  /** Optional discovered copy metadata (repository statuses) from `projectCopies.discover`. */
  readonly candidates?: readonly ProjectCopyCandidate[];
  /** Source machine's last local Git status for repository comparison (1435/2002). */
  readonly sourceStatus?: MachineSyncStatus | null;
  /** Opens Sync / Compare all files for an already linked copy (AC-04, AC-06). */
  readonly onReviewDifferences?: (copy: RegisteredCopyItem) => void;
  /** The copy is linked, or already was: use it. */
  readonly onUse: (projectId: ProjectId) => void;
  readonly onSeparate: () => void;
  readonly onCancel: () => void;
}) {
  const tx = useTx();
  const { source, found } = props;
  const [picked, setPicked] = useState<string | null>(null);
  // Kept as one object: the link dialog starts over when its candidate changes identity.
  const [target, setTarget] = useState<ProjectLinkTarget | null>(null);
  const linked = useRef(false);
  const copies: ReadonlyArray<RegisteredCopyItem> =
    found.kind === "none" ? [] : found.kind === "several" ? found.copies : [found.copy];
  const chosen =
    copies.length === 1 ? copies[0] : copies.find((candidate) => candidate.id === picked);
  const shared = source.workspaceSettings?.logicalProject?.id;
  const isLinked = (copy: RegisteredCopyItem) =>
    shared !== undefined && copy.workspaceSettings?.logicalProject?.id === shared;
  const allLinked = copies.length > 0 && copies.every(isLinked);

  const candidateFor = (copy: RegisteredCopyItem): ProjectCopyCandidate | null =>
    props.candidates?.find(
      (candidate) =>
        candidate.projectId === copy.id || candidate.canonicalPath === copy.workspaceRoot,
    ) ?? null;

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {tx("{machine} already has {title}", { machine: props.destName, title: props.title })}
        </DialogTitle>
        <DialogDescription>
          {allLinked
            ? tx("It is already linked to {source}.", { source: props.sourceName })
            : copies.length > 1
              ? tx("Choose the copy to link to {source}. Nothing is deleted.", {
                  source: props.sourceName,
                })
              : tx("Link it to {source} to work on one project from both machines.", {
                  source: props.sourceName,
                })}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4" data-slot="add-existing-copies">
          {copies.length > 1 ? (
            <RadioGroup
              aria-label={tx("Copies on {machine}", { machine: props.destName })}
              value={picked ?? ""}
              onValueChange={(value) => setPicked(String(value))}
            >
              {copies.map((copy) => (
                <label
                  key={copy.id}
                  className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm"
                >
                  <Radio value={copy.id} className="mt-0.5 shrink-0" />
                  <CopyPlace
                    copy={copy}
                    linked={isLinked(copy)}
                    destName={props.destName}
                    sourceName={props.sourceName}
                    candidate={candidateFor(copy)}
                    sourceStatus={props.sourceStatus ?? null}
                  />
                </label>
              ))}
            </RadioGroup>
          ) : (
            chosen && (
              <div className="rounded-lg border px-3 py-2.5 text-sm">
                <CopyPlace
                  copy={chosen}
                  linked={isLinked(chosen)}
                  destName={props.destName}
                  sourceName={props.sourceName}
                  candidate={candidateFor(chosen)}
                  sourceStatus={props.sourceStatus ?? null}
                />
              </div>
            )
          )}
          {props.linkProblem && !allLinked && (
            <p role="alert" className="text-sm text-destructive-foreground">
              {props.linkProblem}
            </p>
          )}
          {props.error && (
            <p role="alert" className="wrap-anywhere text-sm text-destructive-foreground">
              {props.error}
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={props.onCancel}>
          {tx("Cancel")}
        </Button>
        {chosen && isLinked(chosen) ? (
          <>
            {props.onReviewDifferences && (
              <Button variant="outline" onClick={() => props.onReviewDifferences!(chosen)}>
                {tx("Review differences")}
              </Button>
            )}
            <Button onClick={() => props.onUse(chosen.id)}>{tx("Open it")}</Button>
          </>
        ) : (
          <>
            <Button variant="outline" onClick={props.onSeparate}>
              {tx("Add as a separate project")}
            </Button>
            <Button
              disabled={!chosen || props.linkProblem !== null}
              onClick={() =>
                chosen && setTarget({ environmentId: chosen.environmentId, projectId: chosen.id })
              }
            >
              {tx("Link it")}
            </Button>
          </>
        )}
      </DialogFooter>
      {target && (
        <ProjectLinkDialog
          open
          onOpenChange={(open) => {
            if (open) return;
            setTarget(null);
            if (linked.current) props.onUse(target.projectId);
          }}
          project={source}
          initialCandidate={target}
          onLinked={() => {
            linked.current = true;
            invalidateProjectCopyCaches({
              sourceEnvironmentId: source.environmentId,
              sourceProjectId: source.id,
              destinationEnvironmentId: target.environmentId,
              destinationProjectId: target.projectId,
            });
          }}
        />
      )}
    </>
  );
}

function CopyPlace({
  copy,
  linked,
  destName,
  sourceName,
  candidate,
  sourceStatus,
}: {
  readonly copy: RegisteredCopyItem;
  readonly linked: boolean;
  readonly destName: string;
  readonly sourceName: string;
  readonly candidate: ProjectCopyCandidate | null;
  readonly sourceStatus: MachineSyncStatus | null;
}) {
  const tx = useTx();
  const comparison = candidate
    ? compareCopyWithSource({
        sourceStatus,
        candidate,
        sourceName,
        destName,
      })
    : null;
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="flex flex-wrap items-center gap-1.5">
        <span className="truncate font-medium">{logicalProjectTitle(copy)}</span>
        <span
          className="shrink-0 rounded-full border border-border px-1.5 py-0.5 text-xs text-muted-foreground"
          data-slot="copy-registration-state"
        >
          {linked
            ? tx("Already on {machine}", { machine: destName })
            : tx("Project found · not linked")}
        </span>
      </span>
      <BreakablePath path={copy.workspaceRoot} className="text-muted-foreground" />
      <span className="flex flex-wrap items-center gap-1.5">
        {comparison && (
          <span
            className={`max-w-full rounded-full border px-1.5 py-0.5 text-xs ${SYNC_TONE_CLASS[comparison.fact.tone]}`}
            data-slot="copy-sync-fact"
            data-tone={comparison.fact.tone}
          >
            {machineSyncWords(comparison.fact, tx)}
          </span>
        )}
        <span className="text-xs text-muted-foreground" data-slot="local-files-not-checked">
          {tx("Local files and secrets not checked")}
        </span>
      </span>
    </span>
  );
}
