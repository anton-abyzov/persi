import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@specweave-studio/client-runtime/state/runtime";
import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import {
  projectDisplayTitle,
  type EnvironmentId,
  type ProjectId,
} from "@specweave-studio/contracts";
import { existingCopyOn } from "@specweave-studio/shared/existingCopy";
import { normalizeGitRemoteUrl } from "@specweave-studio/shared/git";
import { LaptopIcon } from "lucide-react";
import { useState } from "react";

import {
  clearAddToMachineJob,
  usableCopy,
  writeAddToMachineJob,
  type AddToMachineJob,
} from "../studio/addToMachine";
import { isTransient, notifyAddToMachineJobs } from "../studio/addToMachineCopy";
import type {
  FolderCopyMachine,
  FolderCopyMatch,
  FolderToAdd,
} from "../studio/folderLinkSuggestion";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Radio, RadioGroup } from "./ui/radio-group";
import { stackedThreadToast, toastManager } from "./ui/toast";

/**
 * The command palette's look for an existing copy before it clones a repository, and
 * what it says when a machine could not be asked. Copies are matched by the shared rule
 * in `existingCopy`; a second project is made only when the person asks for one.
 */

export interface RepositoryCopy {
  readonly project: EnvironmentProject & { readonly workspaceRoot: string };
  readonly machine: string;
}

export interface RepositoryCopies {
  /** `here`: on the machine the clone goes to. `elsewhere`: only on other machines. */
  readonly where: "here" | "elsewhere";
  readonly copies: ReadonlyArray<RepositoryCopy>;
}

/**
 * The projects at the root of the repository `remoteUrl` names: those on the destination,
 * else those on other connected machines the new clone could be linked with. Copies that are
 * already one shared project count once. Null when the clone can start without a question.
 */
export function findRepositoryCopies(input: {
  readonly remoteUrl: string;
  readonly destination: EnvironmentId;
  /** The destination reports clone progress, which the link after the clone waits for. */
  readonly tracksClones: boolean;
  readonly machines: ReadonlyArray<FolderCopyMachine>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
}): RepositoryCopies | null {
  const canonicalKey = normalizeGitRemoteUrl(input.remoteUrl).toLowerCase();
  if (canonicalKey.length === 0) return null;
  // The clone as it will be: a checkout whose project folder is the repository root.
  const root = "/repository";
  const source = {
    id: "",
    workspaceRoot: root,
    repositoryIdentity: {
      canonicalKey,
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: input.remoteUrl,
      },
      rootPath: root,
    },
  };
  const copiesOn = (machine: FolderCopyMachine): RepositoryCopy[] => {
    const found = existingCopyOn({
      source,
      candidates: input.projects.filter(
        (project): project is RepositoryCopy["project"] =>
          project.environmentId === machine.environmentId &&
          usableCopy(project) &&
          project.workspaceSettings?.origin !== "automated",
      ),
    });
    const projects =
      found.kind === "none" ? [] : found.kind === "several" ? found.copies : [found.copy];
    return projects.map((project) => ({ project, machine: machine.label }));
  };

  const destination = input.machines.find((machine) => machine.environmentId === input.destination);
  if (!destination) return null;
  const here = copiesOn(destination);
  if (here.length > 0) return { where: "here", copies: here };
  if (!input.tracksClones || destination.supportsLink !== true) return null;

  const shared = new Set<string>();
  const elsewhere = input.machines
    .filter(
      (machine) =>
        machine.environmentId !== input.destination &&
        machine.connected &&
        machine.supportsLink === true,
    )
    .flatMap(copiesOn)
    .filter(({ project }) => {
      const id = project.workspaceSettings?.logicalProject?.id;
      if (id === undefined) return true;
      if (shared.has(id)) return false;
      shared.add(id);
      return true;
    });
  return elsewhere.length === 0 ? null : { where: "elsewhere", copies: elsewhere };
}

/** The job AddToMachineJobRunner reads to link a clone with `source` once it is done. */
export function cloneLinkJob(
  source: RepositoryCopy["project"],
  destination: AddToMachineJob["destination"],
): AddToMachineJob {
  return {
    version: 1,
    source: {
      environmentId: source.environmentId,
      projectId: source.id,
      workspaceRoot: source.workspaceRoot,
    },
    destination,
    copyIgnored: false,
    secrets: [],
    createdAt: new Date().toISOString(),
  };
}

/**
 * Starts a clone with its link job saved first, so a lost answer never leaves the clone
 * unlinked. Only a definite refusal drops the job: after an interruption or a dropped
 * connection the clone may be running there.
 */
export async function startCloneWithJob<A>(
  job: AddToMachineJob | null,
  start: () => Promise<AtomCommandResult<A, unknown>>,
): Promise<AtomCommandResult<A, unknown>> {
  if (job === null) return start();
  writeAddToMachineJob(job);
  notifyAddToMachineJobs();
  const result = await start();
  if (
    result._tag === "Failure" &&
    !isAtomCommandInterrupted(result) &&
    !isTransient(squashAtomCommandFailure(result))
  ) {
    clearAddToMachineJob(job.destination.environmentId, job.destination.projectId);
    notifyAddToMachineJobs();
  }
  return result;
}

/** The folder check, with the machines that could not be asked. It never fails. */
export async function checkFolderCopies(
  find: (folder: FolderToAdd) => Promise<ReadonlyArray<FolderCopyMatch>>,
  folder: FolderToAdd,
): Promise<{
  readonly matches: ReadonlyArray<FolderCopyMatch>;
  readonly notChecked: ReadonlyArray<string>;
}> {
  const notChecked: string[] = [];
  const matches = await find({
    ...folder,
    onNotChecked: (machines) => notChecked.push(...machines),
  }).catch(() => []);
  return { matches, notChecked };
}

/** Says which machines were not asked about a folder that is now a project. */
export function announceNotChecked(machines: ReadonlyArray<string>): void {
  if (machines.length === 0) return;
  toastManager.add(
    stackedThreadToast({
      type: "info",
      title: `${machines.join(", ")} ${machines.length === 1 ? "was" : "were"} not checked for copies`,
      description:
        "Persi could not ask about this folder there. If the project is there too, link the two in project settings.",
    }),
  );
}

export interface RepositoryCopiesRequest {
  /** The repository as the person named it, without a login. */
  readonly repository: string;
  /** The machine the clone goes to. */
  readonly destination: string;
  readonly found: RepositoryCopies;
  readonly open: (projectId: ProjectId) => Promise<void>;
  /** Clones, linking with the copy given; false when it did not start (already reported). */
  readonly clone: (linkWith: RepositoryCopy | null) => Promise<boolean>;
}

const copyKey = ({ project }: RepositoryCopy) => `${project.environmentId}:${project.id}`;

/** The repository is a project already: open it or link the clone, unless asked otherwise. */
export function RepositoryCopiesDialog({
  request,
  onClose,
}: {
  readonly request: RepositoryCopiesRequest;
  readonly onClose: () => void;
}) {
  const { copies, where } = request.found;
  const [selected, setSelected] = useState(() => (copies[0] ? copyKey(copies[0]) : ""));
  const [busy, setBusy] = useState<"primary" | "separate" | null>(null);
  const [failed, setFailed] = useState(false);
  const copy = copies.find((item) => copyKey(item) === selected) ?? copies[0];
  if (!copy) return null;

  const run = async (intent: "primary" | "separate") => {
    if (busy !== null) return;
    setBusy(intent);
    setFailed(false);
    if (intent === "primary" && where === "here") {
      await request.open(copy.project.id);
      setBusy(null);
      return;
    }
    const started = await request.clone(intent === "primary" ? copy : null).catch(() => false);
    setBusy(null);
    setFailed(!started);
  };

  const single = copies.length === 1;
  const title = projectDisplayTitle(copy.project);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && busy === null) onClose();
      }}
    >
      <DialogPopup showCloseButton={busy === null} className="w-full sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {where === "here"
              ? `${single ? title : request.repository} is already on ${copy.machine}`
              : single
                ? `${title} is also on ${copy.machine}`
                : `${request.repository} is already on another machine`}
          </DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {where === "here"
              ? single
                ? `${request.repository} is already a project there, in ${copy.project.workspaceRoot}.`
                : "Several projects there use this repository. Choose the one to open."
              : `${single ? "Persi" : "Choose the project to link with. Persi"} clones ${request.repository} to ${request.destination} and links the two as one project. Each machine keeps its own coordinator.`}
          </DialogDescription>
        </DialogHeader>
        {single && !failed ? null : (
          <DialogPanel>
            <div className="flex flex-col gap-4">
              {single ? null : (
                <RadioGroup
                  value={copyKey(copy)}
                  onValueChange={(value) => setSelected(String(value))}
                  disabled={busy !== null}
                  aria-label="Existing project"
                >
                  {copies.map((item) => (
                    <label
                      key={copyKey(item)}
                      data-slot="repository-copy"
                      className={`grid min-w-0 grid-cols-[1.125rem_1rem_minmax(0,1fr)] items-start gap-x-3 rounded-lg border p-3 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-background ${
                        item === copy ? "border-primary bg-accent/40" : "border-border"
                      } ${busy !== null ? "cursor-default" : "cursor-pointer hover:bg-accent/40"}`}
                    >
                      <span className="flex h-5 items-center justify-center">
                        <Radio value={copyKey(item)} />
                      </span>
                      <span className="flex h-5 items-center justify-center">
                        <LaptopIcon className="size-4 shrink-0" aria-hidden />
                      </span>
                      <span className="min-w-0 text-sm leading-5">
                        <span className="block wrap-anywhere font-medium">
                          {`${projectDisplayTitle(item.project)} on ${item.machine}`}
                        </span>
                        <span className="block break-all text-xs text-muted-foreground">
                          {item.project.workspaceRoot}
                        </span>
                      </span>
                    </label>
                  ))}
                </RadioGroup>
              )}
              {failed ? (
                <p role="alert" className="text-sm text-destructive-foreground">
                  The clone did not start. Check the notification and try again.
                </p>
              ) : null}
            </div>
          </DialogPanel>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy !== null} onClick={() => void run("separate")}>
            {busy === "separate" ? "Cloning" : "Add as a separate project"}
          </Button>
          <Button disabled={busy !== null} onClick={() => void run("primary")}>
            {where === "here"
              ? busy === "primary"
                ? "Opening"
                : "Open it"
              : busy === "primary"
                ? "Cloning"
                : "Clone and link"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
