import { renderRich } from "../../i18n/rich";
import { useTx } from "../../i18n";
import { scopeProjectRef } from "@specweave-studio/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@specweave-studio/client-runtime/state/runtime";
import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import {
  logicalProjectTitle,
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type FolderCopyOffer,
  type FolderCopySourceSummary,
  type FolderCopyStatus,
  type ProjectId,
  type SourceControlInspectDestinationResult,
} from "@specweave-studio/contracts";
import { repositoryPlaceOf } from "@specweave-studio/shared/existingCopy";
import { ArrowRightIcon } from "lucide-react";
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { newProjectId, randomUUID } from "~/lib/utils";
import {
  readProjects,
  useEnvironmentShellLive,
  useProjects,
  waitForProject,
} from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  alternateFolder,
  clearAddToMachineJob,
  cloneUrlFor,
  cloneUrlsFor,
  copiesOnMachine,
  defaultDestinationFolder,
  destinationPlan,
  IGNORED_FILES_NOTE,
  writeAddToMachineJob,
  type AddToMachineJob,
  type CloneProtocol,
  type DestinationPlan,
} from "~/studio/addToMachine";
import {
  addCopySelection,
  cancelCopy,
  isAbort,
  isCopyError,
  isTransient,
  messageOf,
  notifyAddToMachineJobs,
  offerAndScan,
  startCopy,
  unwrap,
  useCopyCommands,
} from "~/studio/addToMachineCopy";
import { useMachineNicknames } from "~/studio/machineNickname";
import { hasProjectFolder } from "~/studio/sendToMachine";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { HandoffSecretsStep } from "../studio/HandoffSecretsStep";
import { receivableSecretFiles } from "../studio/handoffCopySecrets";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Radio, RadioGroup } from "../ui/radio-group";
import { RemoteFolderBrowser } from "../studio/RemoteFolderBrowser";
import { DestinationReadiness } from "../machineTools/DestinationReadiness";
import { AddToMachineConsolidate } from "./AddToMachineConsolidate";
import { AddToMachineCopies } from "./AddToMachineCopies";
import { useSecretsGate } from "../studio/useSecretsGate";

const INSPECT_DEBOUNCE_MS = 300;

export interface AddToMachineDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly source: EnvironmentProject;
  readonly destinationEnvironmentId: EnvironmentId;
  /** "Add as a separate project" was already chosen: opens there, not on the copies. */
  readonly initialSeparate?: boolean;
  readonly onAdded: (target: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }) => void;
}

/** What the open dialog tells its wrapper: whether closing is allowed, and what closing does. */
interface CloseGuard {
  busy: boolean;
  onClose: (() => void) | null;
}

/**
 * Run on → Add to another machine (AC-03..AC-08): clone the project's repository
 * onto a machine that lacks it, or link and consolidate a checkout already there.
 * A machine that already has the project is asked to link that copy; another project
 * there is made only by choosing "Add as a separate project".
 */
export function AddToMachineDialog(props: AddToMachineDialogProps) {
  const guard = useRef<CloseGuard>({ busy: false, onClose: null });
  const setGuard = useCallback((patch: Partial<CloseGuard>) => {
    Object.assign(guard.current, patch);
  }, []);
  const { onOpenChange } = props;
  const change = (next: boolean) => {
    if (!next) {
      if (guard.current.busy) return;
      const onClose = guard.current.onClose;
      guard.current = { busy: false, onClose: null };
      onClose?.();
    }
    onOpenChange(next);
  };
  return (
    <Dialog open={props.open} onOpenChange={change}>
      <DialogPopup className="max-w-lg" data-testid="add-to-machine-dialog">
        {/* Adding copies the project's folder; a project with no folder is never offered it. */}
        {props.open && hasProjectFolder(props.source) && (
          <AddToMachineBody
            {...props}
            source={props.source}
            setGuard={setGuard}
            close={() => change(false)}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

type Inspection =
  | { readonly key: string; readonly result: SourceControlInspectDestinationResult }
  | { readonly key: string; readonly error: string };

type Scan =
  | { readonly state: "scanning" }
  | {
      readonly state: "ready";
      readonly offer: FolderCopyOffer;
      readonly summary: FolderCopySourceSummary;
    }
  | { readonly state: "failed"; readonly message: string };

type Stage =
  | { readonly kind: "setup" }
  | { readonly kind: "started" }
  | {
      readonly kind: "consolidate";
      readonly offer: FolderCopyOffer;
      readonly summary: FolderCopySourceSummary;
      readonly status: FolderCopyStatus;
    };

export function remoteAccessMessage(machine: string, detail: string | null): string {
  const fix = `${machine} can't read this repository. Sign in to GitHub on ${machine} (gh auth login or an SSH key), then try again.`;
  return detail ? `${fix} ${detail}` : fix;
}

function AddToMachineBody({
  source,
  destinationEnvironmentId: destination,
  initialSeparate = false,
  onAdded,
  setGuard,
  close,
}: Omit<AddToMachineDialogProps, "source"> & {
  readonly source: EnvironmentProject & { readonly workspaceRoot: string };
  readonly setGuard: (patch: Partial<CloseGuard>) => void;
  readonly close: () => void;
}) {
  const tx = useTx();
  const sourceEnvironment = useEnvironment(source.environmentId);
  const destinationEnvironment = useEnvironment(destination);
  const names = useMachineNicknames();
  const sourceName = names(source.environmentId, sourceEnvironment?.label);
  const destName = names(destination, destinationEnvironment?.label);
  const title = logicalProjectTitle(source);
  const capabilities = destinationEnvironment?.serverConfig?.environment.capabilities;
  const connected = destinationEnvironment?.serverConfig != null;
  const checksSupported = capabilities?.cloneDestinationChecks === true;
  const linkSupported =
    capabilities?.projectLink === true &&
    sourceEnvironment?.serverConfig?.environment.capabilities.projectLink === true;

  const urls = useMemo(
    () => (source.repositoryIdentity ? cloneUrlsFor(source.repositoryIdentity) : null),
    [source.repositoryIdentity],
  );
  const [protocol, setProtocol] = useState<CloneProtocol>(() => urls?.preferred ?? "https");
  const remoteUrl = urls ? cloneUrlFor(urls, protocol) : null;
  const [folder, setFolder] = useState(() => defaultDestinationFolder(source.workspaceRoot));
  const [copyIgnored, setCopyIgnored] = useState(false);
  // Secrets travel by default, shown as one checked line; unticking it leaves them here.
  const [includeSecrets, setIncludeSecrets] = useState(true);
  // Secret files the person unticked: a new scan never ticks them again.
  const [secretsOut, setSecretsOut] = useState<ReadonlyArray<string>>([]);
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [scan, setScan] = useState<Scan>({ state: "scanning" });
  const [scanRound, setScanRound] = useState(0);
  const [stage, setStage] = useState<Stage>({ kind: "setup" });
  const [busy, setBusy] = useState(false);
  const [childBusy, setChildBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Chosen by the person: the clone becomes a project of its own and is never linked.
  const [separate, setSeparate] = useState(initialSeparate);
  // A clone request with no answer: it may have started, so a retry asks for the same project.
  const unanswered = useRef<{ readonly projectId: ProjectId; readonly folder: string } | null>(
    null,
  );

  const projects = useProjects();
  const projectsListed = useEnvironmentShellLive(destination);
  const found = useMemo(
    () => copiesOnMachine({ source, environmentId: destination, projects }),
    [source, destination, projects],
  );
  // The clone made here joins that list too, so a running or started one keeps its view.
  const copiesShown =
    connected && found.kind !== "none" && !separate && !busy && stage.kind === "setup";
  // Known before anything is made there: an unlinked clone would be listed as a second project.
  const linkProblem = linkSupported
    ? null
    : !sourceEnvironment?.serverConfig
      ? tx("{machine} is not connected. Connect it, then try again.", { machine: sourceName })
      : tx("Update Persi on {machine} to link projects.", {
          machine: capabilities?.projectLink === true ? sourceName : destName,
        });
  // Null when it cannot be worked out, which is not the same as the repository's root.
  const place = repositoryPlaceOf(source);
  const cloneLinkProblem =
    linkProblem ??
    (place === ""
      ? null
      : place === null
        ? tx(
            "Persi cannot tell which folder of its repository this project is, so a copy cannot be linked.",
          )
        : tx(
            "This project is the folder {folder} inside a repository. A clone adds the whole repository, so it cannot be linked.",
            { folder: place },
          ));
  /** A separate project never takes over a checkout that is already there. */
  const planFor = (result: SourceControlInspectDestinationResult): DestinationPlan => {
    const next = destinationPlan(result);
    return separate && next.kind === "consolidate"
      ? {
          kind: "refuse",
          reason: tx("That folder is already a checkout of this repository."),
          suggestion: alternateFolder(result.path),
        }
      : next;
  };

  const checkRemoteAccess = useAtomCommand(sourceControlEnvironment.checkRemoteAccess, {
    reportFailure: false,
  });
  const inspectDestination = useAtomCommand(sourceControlEnvironment.inspectDestination, {
    reportFailure: false,
  });
  const startProjectClone = useAtomCommand(sourceControlEnvironment.startProjectClone, {
    reportFailure: false,
  });
  const commands = useCopyCommands();
  const latest = useRef({ commands, inspectDestination, sourceName });
  useEffect(() => {
    latest.current = { commands, inspectDestination, sourceName };
  });

  // The dialog's copy offer: withdrawn on close unless a consolidation applied it.
  const offerRef = useRef<{
    operationId: string;
    destinationStarted: boolean;
    applied: boolean;
  } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    return () => controller.abort();
  }, []);

  useEffect(() => {
    setGuard({ busy: busy || childBusy });
  }, [busy, childBusy, setGuard]);

  const folderPath = folder.trim();
  const inspectionKey = JSON.stringify([folderPath, remoteUrl]);
  const ready = connected && checksSupported && remoteUrl !== null && !copiesShown;

  useEffect(() => {
    if (!ready || folderPath === "" || remoteUrl === null) return;
    let live = true;
    const timer = setTimeout(() => {
      void latest.current
        .inspectDestination({ environmentId: destination, input: { path: folderPath, remoteUrl } })
        .then((result) => {
          if (!live) return;
          if (result._tag === "Success")
            setInspection({ key: inspectionKey, result: result.value });
          else if (!isAtomCommandInterrupted(result))
            setInspection({
              key: inspectionKey,
              error: messageOf(
                squashAtomCommandFailure(result),
                `${destName} could not check that folder.`,
              ),
            });
        });
    }, INSPECT_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [ready, folderPath, remoteUrl, inspectionKey, destination, destName]);

  // Secret-like files are listed by a source-side scan; nothing happens on the destination yet.
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const operationId = randomUUID();
    const sourceEnvironmentId = source.environmentId;
    offerRef.current = { operationId, destinationStarted: false, applied: false };
    offerAndScan(latest.current.commands, {
      source: { environmentId: sourceEnvironmentId, projectId: source.id },
      destinationEnvironmentId: destination,
      operationId,
      signal: controller.signal,
      wholeFolder: true,
    }).then(
      ({ offer, summary }) => {
        if (!controller.signal.aborted) setScan({ state: "ready", offer, summary });
      },
      (cause: unknown) => {
        if (controller.signal.aborted || isAbort(cause)) return;
        const { sourceName } = latest.current;
        setScan({
          state: "failed",
          message: isCopyError(cause, "no_private_url")
            ? `${sourceName} has no private address yet, so files can't be copied from it. Turn on remote access for ${sourceName} in Settings > Machines, then try again.`
            : messageOf(cause, `${sourceName} could not list the project's files.`),
        });
      },
    );
    return () => {
      controller.abort();
      setScan({ state: "scanning" });
      const current = offerRef.current;
      if (current?.operationId !== operationId || current.applied) return;
      offerRef.current = null;
      void cancelCopy(latest.current.commands, {
        sourceEnvironmentId,
        destinationEnvironmentId: current.destinationStarted ? destination : null,
        operationId,
        reason: "Add to another machine was closed.",
      });
    };
    // scanRound restarts the scan after a cancelled consolidation used up the offer.
  }, [ready, scanRound, source.environmentId, source.id, destination]);

  const current = inspection?.key === inspectionKey ? inspection : null;
  const result = current && "result" in current ? current.result : null;
  const plan = result ? planFor(result) : null;
  const secretFiles = scan.state === "ready" ? scan.summary.secretFiles : [];
  const extrasBlocked = scan.state === "failed";
  const secretCandidates = receivableSecretFiles(
    secretFiles,
    capabilities?.homeSecretFiles === true,
  ).map((file) => file.path);
  // A window on another machine may not send secrets from the source: they stay there.
  const secretsGate = useSecretsGate(source.environmentId, sourceName);
  const secretsIncluded = includeSecrets && !secretsGate.blocked;
  const secrets = secretsIncluded
    ? secretCandidates.filter((path) => !secretsOut.includes(path))
    : [];
  const locked = busy || stage.kind !== "setup";

  const blocker = !connected
    ? `${destName} is not connected. Connect it, then try again.`
    : !checksSupported
      ? `${destName} needs a newer Persi to add projects. Update Persi on ${destName}, then try again.`
      : !urls
        ? tx(
            "This project has no Git remote, so {machine} has nothing to clone from. Copy its folder there instead: the machine menu > Add to another machine… > Copy the whole folder.",
            { machine: destName },
          )
        : null;

  const run = async (work: (signal: AbortSignal | undefined) => Promise<void>) => {
    setBusy(true);
    setError(null);
    const signal = abortRef.current?.signal;
    try {
      await work(signal);
    } catch (cause) {
      if (!isAbort(cause) && !signal?.aborted) setError(messageOf(cause, "Something went wrong."));
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  };

  /** AC-04 and AC-06 again at click time: the folder or the sign-in may have changed. */
  const precheck = async () => {
    if (remoteUrl === null) return null;
    const access = unwrap(
      await checkRemoteAccess({ environmentId: destination, input: { remoteUrl } }),
    );
    if (access.status !== "ok") {
      setError(remoteAccessMessage(destName, access.detail));
      return null;
    }
    const inspected = unwrap(
      await inspectDestination({
        environmentId: destination,
        input: { path: folderPath, remoteUrl },
      }),
    );
    setInspection({ key: inspectionKey, result: inspected });
    return { remoteUrl, inspected, plan: planFor(inspected) };
  };

  /** Asked again at click time: another window may have added the project meanwhile. */
  const copyAppeared = () =>
    copiesOnMachine({ source, environmentId: destination, projects: readProjects() }).kind !==
    "none";

  const clone = () =>
    run(async () => {
      const checked = await precheck();
      if (!checked || checked.plan.kind !== "clone") return;
      // The copy is shown instead.
      if (!separate && copyAppeared()) return;
      const workspaceRoot = checked.inspected.path;
      const retried = unanswered.current?.folder === workspaceRoot ? unanswered.current : null;
      const projectId = retried?.projectId ?? newProjectId();
      const job: AddToMachineJob = {
        version: 1,
        source: {
          environmentId: source.environmentId,
          projectId: source.id,
          workspaceRoot: source.workspaceRoot,
        },
        destination: { environmentId: destination, projectId, workspaceRoot },
        copyIgnored: copyIgnored && !extrasBlocked,
        secrets: extrasBlocked ? [] : secrets,
        createdAt: new Date().toISOString(),
        ...(separate ? { link: false as const } : {}),
      };
      // Stored before the request: a tab closed before the answer still gets its clone linked.
      if (!separate || job.copyIgnored || job.secrets.length > 0) writeAddToMachineJob(job);
      else clearAddToMachineJob(destination, projectId);
      const started = await startProjectClone({
        environmentId: destination,
        input: {
          projectId,
          title: source.title,
          createdAt: new Date().toISOString(),
          remoteUrl: checked.remoteUrl,
          destinationPath: workspaceRoot,
        },
      });
      if (started._tag === "Failure") {
        const cause = squashAtomCommandFailure(started);
        if (isAtomCommandInterrupted(started) || isTransient(cause)) {
          unanswered.current = { projectId, folder: workspaceRoot };
          notifyAddToMachineJobs();
          setError(
            separate
              ? tx("{machine} did not answer. If the clone started, it appears in the sidebar.", {
                  machine: destName,
                })
              : tx(
                  "{machine} did not answer. If the clone started, Persi links it when {machine} is back.",
                  { machine: destName },
                ),
          );
          return;
        }
        // A refused retry says nothing about the first request, which may have started.
        if (!retried) clearAddToMachineJob(destination, projectId);
        setError(messageOf(cause, "The clone could not start."));
        return;
      }
      setStage({ kind: "started" });
      notifyAddToMachineJobs();
      try {
        await waitForProject(scopeProjectRef(destination, projectId), 10_000);
      } catch {
        throw new Error(
          `The clone started on ${destName}, but the project has not shown up here yet. It appears in the sidebar once it does.`,
        );
      }
      onAdded({ environmentId: destination, projectId });
    });

  const consolidate = () =>
    run(async (signal) => {
      if (scan.state !== "ready" || !offerRef.current || cloneLinkProblem !== null) return;
      const checked = await precheck();
      if (!checked || checked.plan.kind !== "consolidate" || copyAppeared()) return;
      offerRef.current.destinationStarted = true;
      const status = await startCopy(commands, {
        offer: scan.offer,
        destinationEnvironmentId: destination,
        targetFolder: checked.inspected.path,
        selection: addCopySelection("consolidate", copyIgnored),
        ...(signal ? { signal } : {}),
      });
      setStage({ kind: "consolidate", offer: scan.offer, summary: scan.summary, status });
    });

  if (stage.kind === "consolidate")
    return (
      <AddToMachineConsolidate
        source={source}
        sourceName={sourceName}
        destinationEnvironmentId={destination}
        destName={destName}
        offer={stage.offer}
        summary={stage.summary}
        initialStatus={stage.status}
        secrets={secrets}
        commands={commands}
        onBusyChange={setChildBusy}
        onApplied={() => {
          if (offerRef.current) offerRef.current.applied = true;
        }}
        onLinked={(projectId) => {
          setGuard({ onClose: () => onAdded({ environmentId: destination, projectId }) });
        }}
        onUndone={() => {
          setGuard({ onClose: null });
        }}
        onCancelled={() => {
          offerRef.current = null;
          setStage({ kind: "setup" });
          setScanRound((round) => round + 1);
        }}
        onClose={close}
      />
    );

  if (copiesShown)
    return (
      <AddToMachineCopies
        source={source}
        sourceName={sourceName}
        destName={destName}
        title={title}
        found={found}
        linkProblem={linkProblem}
        onUse={(projectId) => {
          setGuard({ onClose: () => onAdded({ environmentId: destination, projectId }) });
          close();
        }}
        onSeparate={() => {
          setError(null);
          setSeparate(true);
        }}
        onCancel={close}
      />
    );

  const primary =
    plan?.kind === "consolidate" ? (
      <Button
        disabled={
          locked ||
          !ready ||
          !projectsListed ||
          cloneLinkProblem !== null ||
          scan.state !== "ready"
        }
        onClick={() => void consolidate()}
      >
        {tx("Link and consolidate")}
      </Button>
    ) : (
      <Button
        // Started before the scan answers, the clone would carry none of the secret files.
        disabled={
          locked ||
          !ready ||
          plan?.kind !== "clone" ||
          capabilities?.projectCloneTracking !== true ||
          (!separate && (!projectsListed || cloneLinkProblem !== null)) ||
          scan.state === "scanning"
        }
        onClick={() => void clone()}
      >
        {separate
          ? tx("Add as a separate project")
          : renderRich(tx("Clone to {destName}"), { destName: destName })}
      </Button>
    );

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {renderRich(tx("Prepare {title} on {destName}"), { title: title, destName: destName })}
        </DialogTitle>
        <DialogDescription>
          {renderRich(
            tx(
              separate
                ? "{destName} gets its own checkout as a separate project. It is not linked to {sourceName}."
                : "{destName} gets its own checkout. Preparing it does not start work or move this thread. The coordinator stays on {sourceName}.",
            ),
            { destName: destName, sourceName: sourceName },
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4">
          <div className="flex min-w-0 items-stretch gap-2 text-sm" data-slot="add-route">
            <MachinePlace
              kind={resolveEnvironmentMachineKind(sourceEnvironment?.serverConfig ?? null)}
              name={sourceName}
              path={source.workspaceRoot}
            />
            <ArrowRightIcon
              aria-label={tx("to")}
              className="size-4 shrink-0 self-center text-muted-foreground"
            />
            <MachinePlace
              kind={resolveEnvironmentMachineKind(destinationEnvironment?.serverConfig ?? null)}
              name={destName}
              path={result?.path ?? folderPath}
            />
          </div>

          {blocker ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {blocker}
            </p>
          ) : (
            <SetupFields
              destName={destName}
              destination={destination}
              sourceFolder={source.workspaceRoot}
              sourceName={sourceName}
              urls={urls!}
              protocol={protocol}
              onProtocolChange={setProtocol}
              remoteUrl={remoteUrl!}
              folder={folder}
              onFolderChange={setFolder}
              disabled={locked}
              inspectionError={current && "error" in current ? current.error : null}
              plan={plan}
              canLink={cloneLinkProblem === null}
              copyIgnored={copyIgnored}
              onCopyIgnoredChange={setCopyIgnored}
              scan={scan}
            />
          )}

          {!blocker && !extrasBlocked && (
            <HandoffSecretsStep
              files={secretFiles}
              hints={scan.state === "ready" ? scan.summary.secretHints : undefined}
              selected={secrets}
              included={secretsIncluded}
              locked={secretsGate.note}
              sourceLabel={sourceName}
              targetLabel={destName}
              homeSupported={capabilities?.homeSecretFiles === true}
              disabled={locked}
              onChange={(included, paths) => {
                setIncludeSecrets(included);
                if (included)
                  setSecretsOut([
                    ...secretsOut.filter((path) => !secretCandidates.includes(path)),
                    ...secretCandidates.filter((path) => !paths.includes(path)),
                  ]);
              }}
            />
          )}

          {!blocker && !separate && cloneLinkProblem && (
            <p role="alert" className="text-sm text-destructive-foreground">
              {cloneLinkProblem}
            </p>
          )}
          {!blocker && !separate && !projectsListed && (
            <p role="status" className="text-muted-foreground text-xs">
              {tx("Checking which projects {machine} already has…", { machine: destName })}
            </p>
          )}

          {!blocker && <DestinationReadiness environmentId={destination} machineName={destName} />}

          {stage.kind === "started" && !error && (
            <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
              {renderRich(tx("Cloning on {destName}…"), { destName: destName })}
            </p>
          )}
          {busy && stage.kind === "setup" && (
            <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
              {renderRich(tx("Checking that {destName} can read the repository…"), {
                destName: destName,
              })}
            </p>
          )}
          {error && (
            <p role="alert" className="wrap-anywhere text-sm text-destructive-foreground">
              {error}
            </p>
          )}
        </div>
      </DialogPanel>
      {stage.kind === "setup" && (
        <DialogFooter variant="bare">
          {separate ? (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setError(null);
                setSeparate(false);
              }}
            >
              {tx("Back")}
            </Button>
          ) : (
            <Button variant="outline" disabled={busy} onClick={close}>
              {tx("Cancel")}
            </Button>
          )}
          {!separate && !blocker && cloneLinkProblem && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setError(null);
                setSeparate(true);
              }}
            >
              {tx("Add as a separate project")}
            </Button>
          )}
          {primary}
        </DialogFooter>
      )}
    </>
  );
}

function MachinePlace({
  kind,
  name,
  path,
}: {
  readonly kind: Parameters<typeof EnvironmentMachineIcon>[0]["kind"];
  readonly name: string;
  readonly path: string;
}) {
  return (
    <div className="flex min-w-0 flex-1 items-start gap-2 rounded-lg border px-2.5 py-2">
      <EnvironmentMachineIcon kind={kind} aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0">
        <p className="truncate font-medium">{name}</p>
        <p className="break-words font-mono text-muted-foreground text-xs">
          {/* Break long paths only after a separator, never mid-name. */}
          {path.split("/").map((segment, index, segments) => (
            <Fragment key={index}>
              {segment}
              {index < segments.length - 1 && (
                <>
                  /<wbr />
                </>
              )}
            </Fragment>
          ))}
        </p>
      </div>
    </div>
  );
}

function SetupFields(props: {
  readonly destName: string;
  /** The machine the clone goes to: Browse lists its folders. */
  readonly destination: EnvironmentId;
  /** The project's folder here; its name ends the path a browsed parent gives. */
  readonly sourceFolder: string;
  readonly sourceName: string;
  readonly urls: ReturnType<typeof cloneUrlsFor>;
  readonly protocol: CloneProtocol;
  readonly onProtocolChange: (protocol: CloneProtocol) => void;
  readonly remoteUrl: string;
  readonly folder: string;
  readonly onFolderChange: (folder: string) => void;
  readonly disabled: boolean;
  readonly inspectionError: string | null;
  readonly plan: ReturnType<typeof destinationPlan> | null;
  /** False when the reason is shown below the fields. */
  readonly canLink: boolean;
  readonly copyIgnored: boolean;
  readonly onCopyIgnoredChange: (on: boolean) => void;
  readonly scan: Scan;
}) {
  const tx = useTx();
  const folderId = useId();
  const { urls, plan, destName } = props;
  const [browsing, setBrowsing] = useState(false);
  const folderName =
    props.sourceFolder
      .replace(/[\\/]+$/u, "")
      .split(/[\\/]/u)
      .pop() || "project";
  // The clone makes its own folder: a browsed folder is where it goes, under the project's name.
  const browseStart =
    props.folder.replace(/[\\/]+[^\\/]*$/u, "") || (props.folder.startsWith("/") ? "/" : "~/");
  return (
    <>
      <div className="space-y-1.5 text-sm" data-slot="add-url">
        {urls.ssh && urls.https ? (
          <RadioGroup
            aria-label={tx("Clone with")}
            value={props.protocol}
            onValueChange={(value) => props.onProtocolChange(value as CloneProtocol)}
            className="flex-row flex-wrap"
          >
            <label className="flex cursor-pointer items-center gap-2">
              {renderRich(tx("{radio}Clone over SSH"), {
                radio: <Radio value="ssh" disabled={props.disabled} />,
              })}
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <Radio value="https" disabled={props.disabled} />
              HTTPS
            </label>
          </RadioGroup>
        ) : (
          <p className="font-medium">{tx("Clone from")}</p>
        )}
        <p className="wrap-anywhere font-mono text-muted-foreground text-xs">{props.remoteUrl}</p>
      </div>

      <div className="grid gap-1.5">
        <Label htmlFor={folderId}>
          {renderRich(tx("Folder on {destName}"), { destName: destName })}
        </Label>
        <div className="flex gap-2">
          <Input
            id={folderId}
            value={props.folder}
            autoComplete="off"
            spellCheck={false}
            disabled={props.disabled}
            onChange={(event) => props.onFolderChange(event.target.value)}
          />
          <Button
            variant="outline"
            disabled={props.disabled}
            aria-expanded={browsing}
            data-slot="add-browse"
            onClick={() => setBrowsing((value) => !value)}
          >
            {tx("Browse…")}
          </Button>
        </div>
        {browsing && (
          <RemoteFolderBrowser
            machine={props.destination}
            start={browseStart}
            disabled={props.disabled}
            onPick={(picked) =>
              props.onFolderChange(
                `${picked.replace(/[\\/]+$/u, "")}${picked.includes("\\") && !picked.includes("/") ? "\\" : "/"}${folderName}`,
              )
            }
          />
        )}
        {props.inspectionError && (
          <p role="alert" className="wrap-anywhere text-destructive-foreground text-xs">
            {props.inspectionError}
          </p>
        )}
        {plan?.kind === "refuse" && (
          <div className="flex flex-wrap items-center gap-2 text-xs" data-slot="add-refuse">
            <p role="alert" className="text-destructive-foreground">
              {plan.reason}
            </p>
            <Button
              size="xs"
              variant="outline"
              disabled={props.disabled}
              onClick={() => props.onFolderChange(plan.suggestion)}
            >
              {renderRich(tx("Use {suggestion}"), { suggestion: plan.suggestion })}
            </Button>
          </div>
        )}
        {plan?.kind === "consolidate" && (
          <p className="text-muted-foreground text-xs" data-slot="add-consolidate">
            {props.canLink
              ? `That folder is already a checkout of this repository. Link and consolidate brings your changes from ${props.sourceName} into it, shows you a preview first, and can be undone.`
              : `That folder is already a checkout of this repository.`}
          </p>
        )}
      </div>

      <div className="space-y-1 text-sm">
        <label className="flex cursor-pointer items-center gap-2">
          {renderRich(tx("{checkbox}Copy ignored files"), {
            checkbox: (
              <Checkbox
                checked={props.copyIgnored}
                disabled={props.disabled || props.scan.state === "failed"}
                onCheckedChange={(checked) => props.onCopyIgnoredChange(checked === true)}
              />
            ),
          })}
        </label>
        <p className="ps-6 text-muted-foreground text-xs">{IGNORED_FILES_NOTE}</p>
      </div>

      {props.scan.state === "scanning" && (
        <p role="status" className="text-muted-foreground text-xs">
          {renderRich(tx("Looking for secret files on {sourceName}…"), {
            sourceName: props.sourceName,
          })}
        </p>
      )}
      {props.scan.state === "failed" && (
        <p role="alert" className="wrap-anywhere text-destructive-foreground text-xs">
          {renderRich(tx("{message} Cloning still works; only extra files can't be copied."), {
            message: props.scan.message,
          })}
        </p>
      )}
    </>
  );
}
