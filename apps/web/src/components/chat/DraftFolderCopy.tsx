import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import { type EnvironmentId, type ProjectId, ThreadId } from "@specweave-studio/contracts";
import { useMemo, useState } from "react";

import { useScratchProject } from "../../hooks/useScratchProject";
import { useTx } from "../../i18n";
import { useEnvironmentShellLive, useProjects } from "../../state/entities";
import { linkSidesProblem, usableCopy } from "../../studio/addToMachine";
import {
  isOrdinaryProjectChoice,
  type ScratchRootLookup,
} from "../../studio/projectListVisibility";
import { hasProjectFolder, isSharedCopy, type FolderProject } from "../../studio/sendToMachine";
import { useNamedEnvironments } from "../settings/useNamedEnvironments";
import { folderCopyStorageKey, readPendingCopy } from "../studio/handoffFolderCopyPending";
import { ProjectLinkDialog, type ProjectLinkTarget } from "../studio/ProjectLinkDialog";
import {
  type MachineHandoffOpenRequest,
  ProjectMachineHandoff,
} from "../studio/ProjectMachineHandoff";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";

/**
 * The projects on a machine that could already be this one. With no Git remote nothing can
 * tell, so every ordinary project there that is not shared with another is listed for the
 * person, and none is suggested. Nothing is asked when the machine already has a linked copy.
 */
function possibleCopies(
  project: EnvironmentProject,
  machine: EnvironmentId,
  projects: ReadonlyArray<EnvironmentProject>,
  scratchRootFor: ScratchRootLookup,
): FolderProject[] {
  const there = projects.filter((item) => item.environmentId === machine);
  const logical = project.workspaceSettings?.logicalProject?.id;
  if (
    logical !== undefined &&
    there.some((item) => item.workspaceSettings?.logicalProject?.id === logical)
  )
    return [];
  return there.filter(
    (item): item is FolderProject =>
      usableCopy(item) &&
      isOrdinaryProjectChoice(item, scratchRootFor, "code") &&
      !isSharedCopy(item, projects),
  );
}

type Step =
  /** The machine has not sent its projects, so a copy there would not be seen yet. */
  | { readonly kind: "wait" }
  | { readonly kind: "ask" }
  /** The folder copy ends in a link these machines cannot make: nothing is copied. */
  | { readonly kind: "blocked" }
  | { readonly kind: "copy" }
  | { readonly kind: "link"; readonly target: ProjectLinkTarget };

/**
 * Add to a machine for a project with no Git remote. There is nothing to clone, so it opens
 * the folder copy review the project menu opens (Review files to transfer), on the machine
 * picked in the menu. When that machine has projects that could already be this one, it asks
 * first, so the person can link one instead of making another copy.
 */
export function DraftFolderCopy({
  project,
  machine,
  seq,
  onClose,
  onLinked,
}: {
  readonly project: EnvironmentProject;
  readonly machine: EnvironmentId;
  /** A new pick of the same machine opens the review again. */
  readonly seq: number;
  readonly onClose: () => void;
  /** The person linked a project already there instead of copying the folder. */
  readonly onLinked?: (target: ProjectLinkTarget) => void;
}) {
  const tx = useTx();
  const projects = useProjects();
  const projectsListed = useEnvironmentShellLive(machine);
  const { scratchWorkspaceRootFor } = useScratchProject();
  const { environments } = useNamedEnvironments();
  const side = (id: EnvironmentId) => {
    const environment = environments.find((item) => item.environmentId === id);
    return {
      label: environment?.label ?? tx("the other machine"),
      capabilities: environment?.serverConfig?.environment.capabilities,
    };
  };
  const linkProblem = linkSidesProblem([side(machine), side(project.environmentId)]);
  const copyStep = (): Step => ({ kind: linkProblem === null ? "copy" : "blocked" });
  const request = useMemo<MachineHandoffOpenRequest>(
    () => ({ mode: "copy", seq, machine }),
    [seq, machine],
  );
  const firstStep = (): Step => {
    // A copy already on its way there opens as it is.
    const pending = readPendingCopy(folderCopyStorageKey(project.environmentId, project.id));
    if (pending && !pending.cancelled && pending.environmentId === machine) return { kind: "copy" };
    if (!projectsListed) return { kind: "wait" };
    return possibleCopies(project, machine, projects, scratchWorkspaceRootFor).length > 0
      ? { kind: "ask" }
      : copyStep();
  };
  // Decided once per pick: the copy itself adds a project there, which must not bring the
  // question up over the running copy. A step that waits is decided when the list arrives,
  // and a blocked one once both machines can link.
  const [state, setState] = useState(() => ({ request, step: firstStep() }));
  let step = state.step;
  if (
    state.request !== request ||
    (step.kind === "wait" && projectsListed) ||
    (step.kind === "blocked" && linkProblem === null)
  ) {
    step = firstStep();
    setState({ request, step });
  }
  // A project with no folder has nothing to copy.
  if (!hasProjectFolder(project)) return null;
  if (step.kind === "wait")
    return <CheckingProjectsDialog project={project} machine={machine} onClose={onClose} />;
  if (step.kind === "blocked" && linkProblem !== null)
    return (
      <CheckingProjectsDialog
        project={project}
        machine={machine}
        problem={tx(linkProblem.text, linkProblem.values)}
        onClose={onClose}
      />
    );
  if (step.kind === "ask")
    return (
      <AlreadyThereDialog
        project={project}
        machine={machine}
        copies={possibleCopies(project, machine, projects, scratchWorkspaceRootFor)}
        onLink={(projectId) =>
          setState({
            request,
            step: { kind: "link", target: { environmentId: machine, projectId } },
          })
        }
        onCopy={() => setState({ request, step: copyStep() })}
        onClose={onClose}
      />
    );
  if (step.kind === "link") {
    const { target } = step;
    return (
      <ProjectLinkDialog
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        project={project}
        initialCandidate={target}
        onLinked={() => onLinked?.(target)}
      />
    );
  }
  return (
    <ProjectMachineHandoff
      project={project}
      coordinatorId={
        project.workspaceSettings?.coordinatorThreadId ??
        ThreadId.make(`project-coordinator:${project.id}`)
      }
      openRequest={request}
      showTrigger={false}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    />
  );
}

function useMachineName(machine: EnvironmentId): string {
  const tx = useTx();
  const { environments } = useNamedEnvironments();
  return (
    environments.find((item) => item.environmentId === machine)?.label ?? tx("the other machine")
  );
}

/** Shown until the machine has sent its projects, or while `problem` holds; nothing is copied. */
function CheckingProjectsDialog({
  project,
  machine,
  problem,
  onClose,
}: {
  readonly project: EnvironmentProject;
  readonly machine: EnvironmentId;
  readonly problem?: string;
  readonly onClose: () => void;
}) {
  const tx = useTx();
  const name = useMachineName(machine);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup data-testid="folder-copy-checking">
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">
            {tx("Add {title} to {name}", { title: project.title, name })}
          </DialogTitle>
          <DialogDescription role={problem ? "alert" : "status"}>
            {problem ?? tx("Checking which projects {machine} already has…", { machine: name })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {tx("Cancel")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** The question itself. Copying the folder still links the new copy, as it always did. */
function AlreadyThereDialog({
  project,
  machine,
  copies,
  onLink,
  onCopy,
  onClose,
}: {
  readonly project: EnvironmentProject;
  readonly machine: EnvironmentId;
  readonly copies: ReadonlyArray<FolderProject>;
  readonly onLink: (projectId: ProjectId) => void;
  readonly onCopy: () => void;
  readonly onClose: () => void;
}) {
  const tx = useTx();
  const [selected, setSelected] = useState("");
  const chosen = copies.find((item) => item.id === selected);
  const name = useMachineName(machine);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup data-testid="folder-already-there">
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">
            {tx("Add {title} to {name}", { title: project.title, name })}
          </DialogTitle>
          <DialogDescription>
            {tx(
              "This project has no Git remote, so Persi can't tell whether {name} already has it. If it does, link that one instead of copying the folder again.",
              { name },
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <h3 className="font-medium text-sm">{tx("Already there? Link one")}</h3>
            <RadioGroup
              value={selected}
              onValueChange={(value) => setSelected(String(value))}
              aria-label={tx("Already there? Link one")}
            >
              {copies.map((item) => (
                <label
                  key={item.id}
                  className="flex min-w-0 cursor-pointer items-start gap-3 rounded-lg border border-border p-3 hover:bg-accent/40 has-[[data-checked]]:border-primary"
                >
                  <Radio value={item.id} />
                  <span className="min-w-0 flex-1 text-sm">
                    <span className="block wrap-anywhere font-medium">{item.title}</span>
                    <span className="block wrap-anywhere text-muted-foreground text-xs">
                      {item.workspaceRoot}
                    </span>
                  </span>
                </label>
              ))}
            </RadioGroup>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onCopy}>
            {tx("Copy the folder")}
          </Button>
          <Button disabled={!chosen} onClick={() => chosen && onLink(chosen.id)}>
            {tx("Link")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
