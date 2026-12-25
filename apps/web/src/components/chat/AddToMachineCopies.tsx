import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import { logicalProjectTitle, type ProjectId } from "@specweave-studio/contracts";
import type { ExistingCopy } from "@specweave-studio/shared/existingCopy";
import { useRef, useState } from "react";

import { useTx } from "../../i18n";
import type { MachineCopy } from "../../studio/addToMachine";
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

/**
 * Add to another machine, when that machine already has the project: link the copy
 * that is there (or open it, when it is linked). The link is always reviewed in
 * ProjectLinkDialog. Another project there needs "Add as a separate project".
 */
export function AddToMachineCopies(props: {
  readonly source: EnvironmentProject;
  readonly sourceName: string;
  readonly destName: string;
  readonly title: string;
  readonly found: ExistingCopy<MachineCopy>;
  /** Why these machines cannot link now, or null. */
  readonly linkProblem: string | null;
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
  const copies: ReadonlyArray<MachineCopy> =
    found.kind === "none" ? [] : found.kind === "several" ? found.copies : [found.copy];
  const chosen =
    copies.length === 1 ? copies[0] : copies.find((candidate) => candidate.id === picked);
  const shared = source.workspaceSettings?.logicalProject?.id;
  const isLinked = (copy: MachineCopy) =>
    shared !== undefined && copy.workspaceSettings?.logicalProject?.id === shared;
  const allLinked = copies.every(isLinked);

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
                <label key={copy.id} className="flex cursor-pointer items-start gap-2 text-sm">
                  <Radio value={copy.id} className="mt-0.5" />
                  <CopyPlace copy={copy} />
                </label>
              ))}
            </RadioGroup>
          ) : (
            chosen && (
              <div className="rounded-lg border px-2.5 py-2 text-sm">
                <CopyPlace copy={chosen} />
              </div>
            )
          )}
          {props.linkProblem && !allLinked && (
            <p role="alert" className="text-sm text-destructive-foreground">
              {props.linkProblem}
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={props.onCancel}>
          {tx("Cancel")}
        </Button>
        <Button variant="outline" onClick={props.onSeparate}>
          {tx("Add as a separate project")}
        </Button>
        {chosen && isLinked(chosen) ? (
          <Button onClick={() => props.onUse(chosen.id)}>{tx("Open it")}</Button>
        ) : (
          <Button
            disabled={!chosen || props.linkProblem !== null}
            onClick={() =>
              chosen && setTarget({ environmentId: chosen.environmentId, projectId: chosen.id })
            }
          >
            {tx("Link it")}
          </Button>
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
          }}
        />
      )}
    </>
  );
}

function CopyPlace({ copy }: { readonly copy: MachineCopy }) {
  return (
    <span className="block min-w-0">
      <span className="block truncate font-medium">{logicalProjectTitle(copy)}</span>
      <span className="wrap-anywhere block font-mono text-muted-foreground text-xs">
        {copy.workspaceRoot}
      </span>
    </span>
  );
}
