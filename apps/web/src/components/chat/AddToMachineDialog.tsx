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
  type ProjectCopiesDiscoverResult,
  type ProjectCopyCandidate,
  type ProjectId,
  type SourceControlInspectDestinationResult,
} from "@specweave-studio/contracts";
import { repositoryPlaceOf, type ExistingCopy } from "@specweave-studio/shared/existingCopy";
import { ArrowRightIcon } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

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
  linkSidesProblem,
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
  useLinkCommands,
} from "~/studio/addToMachineCopy";
import { useMachineNicknames } from "~/studio/machineNickname";
import {
  classifyProjectCopiesError,
  clearPendingCopyAdoption,
  deriveDestinationCopyState,
  invalidateProjectCopyCaches,
  projectCopiesDiscoveryKey,
  projectCopiesErrorCode,
  useProjectCopiesCommands,
  writePendingCopyAdoption,
  writeProjectCopiesDiscovery,
  type ProjectCopiesUnavailableError,
} from "~/studio/projectCopies";
import { linkCopyAsWorkers } from "~/studio/projectLink";
import { refreshSyncStatus, syncMachineKey, useSyncStatusReads } from "~/studio/projectSync";
import { hasProjectFolder } from "~/studio/sendToMachine";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { HandoffSecretsStep } from "../studio/HandoffSecretsStep";
import { receivableSecretFiles } from "../studio/handoffCopySecrets";
import { ProjectSyncDialog } from "../studio/ProjectSyncDialog";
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
import { AddToMachineCopies, type RegisteredCopyItem } from "./AddToMachineCopies";
import {
  DiscoveryDetails,
  ExistingProjectCheckingView,
  ExistingProjectCopy,
  ExistingProjectUnavailableView,
  MachinePlace,
} from "./ExistingProjectCopy";
import { useSecretsGate } from "../studio/useSecretsGate";

const INSPECT_DEBOUNCE_MS = 300;

export interface AddToMachineDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly source: EnvironmentProject;
  readonly destinationEnvironmentId: EnvironmentId;
  /** "Add as a separate project" was already chosen: opens there, not on the copies. */
  readonly initialSeparate?: boolean;
  /** Optional hook to open Compare all files / Sync for an already linked copy. */
  readonly onReviewDifferences?: (copy: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }) => void;
  /** Optional hook to open Compare all files for an already linked copy. */
  readonly onCompareFiles?: (copy: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }) => void;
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
 * Run on → Add to another machine (AC-03..AC-08) and existing-copy discovery (1543):
 * checks the destination for registered or unregistered copies before starting any
 * source scan or clone, offers link-only adoption without copying repository files,
 * or clones / consolidates when no copy is used.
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
  | { readonly kind: "comparing" }
  | { readonly kind: "started" }
  | {
      readonly kind: "consolidate";
      readonly offer: FolderCopyOffer;
      readonly summary: FolderCopySourceSummary;
      readonly status: FolderCopyStatus;
      readonly fromCompare?: boolean;
    };

type Discovery =
  | { readonly status: "idle"; readonly result: null; readonly error: null }
  | { readonly status: "checking"; readonly result: null; readonly error: null }
  | { readonly status: "ready"; readonly result: ProjectCopiesDiscoverResult; readonly error: null }
  | {
      readonly status: "error";
      readonly result: null;
      readonly error: ProjectCopiesUnavailableError;
    };

interface PendingAdoptLink {
  readonly operationId: string;
  readonly projectId: ProjectId;
  readonly canonicalPath: string;
}

export function remoteAccessMessage(machine: string, detail: string | null): string {
  const fix = `${machine} can't read this repository. Sign in to GitHub on ${machine} (gh auth login or an SSH key), then try again.`;
  return detail ? `${fix} ${detail}` : fix;
}

function AddToMachineBody({
  source,
  destinationEnvironmentId: destination,
  initialSeparate = false,
  onReviewDifferences,
  onCompareFiles,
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
  const discoverySupported = capabilities?.projectCopiesDiscovery === true;

  const urls = useMemo(
    () => (source.repositoryIdentity ? cloneUrlsFor(source.repositoryIdentity) : null),
    [source.repositoryIdentity],
  );
  const [protocol, setProtocol] = useState<CloneProtocol>(() => urls?.preferred ?? "https");
  const remoteUrl = urls ? cloneUrlFor(urls, protocol) : null;
  const initialSuggestedFolder = useMemo(
    () =>
      defaultDestinationFolder(
        source.workspaceRoot,
        destinationEnvironment?.serverConfig?.suggestedProjectsRoot,
      ),
    [source.workspaceRoot, destinationEnvironment?.serverConfig?.suggestedProjectsRoot],
  );
  const [folder, setFolder] = useState(initialSuggestedFolder);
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
  // Chosen by the person from an unregistered copy view to enter setup/clone instead.
  const [chooseAnother, setChooseAnother] = useState(false);
  const [browseRoot, setBrowseRoot] = useState<string | null>(null);
  const [discoveryRound, setDiscoveryRound] = useState(0);
  const [discovery, setDiscovery] = useState<Discovery>(() =>
    connected && discoverySupported && !initialSeparate
      ? { status: "checking", result: null, error: null }
      : { status: "idle", result: null, error: null },
  );
  const [pendingAdoptLink, setPendingAdoptLink] = useState<PendingAdoptLink | null>(null);
  const [syncReviewCopy, setSyncReviewCopy] = useState<RegisteredCopyItem | null>(null);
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
  const syncReadOf = useSyncStatusReads();
  const sourceSyncRead = syncReadOf(
    syncMachineKey({ environmentId: source.environmentId, projectId: source.id }),
  );
  const sourceStatus = sourceSyncRead?.kind === "status" ? sourceSyncRead.status : null;

  // Known before anything is made there: an unlinked clone would be listed as a second project.
  const linkBlocked = linkSidesProblem([
    { label: destName, capabilities },
    {
      label: sourceName,
      capabilities: sourceEnvironment?.serverConfig?.environment.capabilities,
    },
  ]);
  const linkProblem = linkBlocked && tx(linkBlocked.text, linkBlocked.values);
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
  const linkCommands = useLinkCommands();
  const projectCopiesCommands = useProjectCopiesCommands();
  const latest = useRef({
    commands,
    inspectDestination,
    projectCopiesCommands,
    sourceName,
    destName,
  });
  useEffect(() => {
    latest.current = {
      commands,
      inspectDestination,
      projectCopiesCommands,
      sourceName,
      destName,
    };
  });

  // Read source machine's local Git status on open, Check again, and Sync close so comparisons stay fresh.
  useEffect(() => {
    if (!connected || !discoverySupported || !sourceEnvironment?.serverConfig) return;
    void refreshSyncStatus([
      { environmentId: source.environmentId, projectId: source.id, label: sourceName },
    ]);
  }, [
    connected,
    discoverySupported,
    sourceEnvironment?.serverConfig,
    source.environmentId,
    source.id,
    sourceName,
    discoveryRound,
  ]);

  // Bounded read-only destination discovery (1543): runs before any source scan or clone.
  useEffect(() => {
    if (
      !connected ||
      !discoverySupported ||
      separate ||
      stage.kind !== "setup" ||
      pendingAdoptLink !== null
    )
      return;
    let live = true;
    setDiscovery({ status: "checking", result: null, error: null });
    const logicalId = source.workspaceSettings?.logicalProject?.id ?? null;
    const linkedProjectId = found.kind === "linked" ? found.copy.id : null;
    void latest.current.projectCopiesCommands
      .discover({
        environmentId: destination,
        input: {
          sourceRepositoryIdentity: source.repositoryIdentity ?? null,
          sourceProjectRelativePath: place,
          sourceLogicalProjectId: logicalId,
          ...(linkedProjectId ? { linkedProjectId } : {}),
          ...(initialSuggestedFolder ? { suggestedPath: initialSuggestedFolder } : {}),
          ...(browseRoot ? { browseRoot } : {}),
        },
      })
      .then((res) => {
        if (!live) return;
        if (res._tag === "Success") {
          writeProjectCopiesDiscovery(
            projectCopiesDiscoveryKey(source.environmentId, source.id, destination),
            {
              result: res.value,
              checkedAt: Date.now(),
              suggestedPath: initialSuggestedFolder,
              ...(browseRoot ? { browseRoot } : {}),
            },
          );
          setDiscovery({ status: "ready", result: res.value, error: null });
        } else if (!isAtomCommandInterrupted(res)) {
          setDiscovery({
            status: "error",
            result: null,
            error: classifyProjectCopiesError(
              squashAtomCommandFailure(res),
              latest.current.destName,
            ),
          });
        }
      });
    return () => {
      live = false;
    };
  }, [
    connected,
    discoverySupported,
    separate,
    stage.kind,
    destination,
    source.environmentId,
    source.id,
    source.repositoryIdentity,
    source.workspaceSettings?.logicalProject?.id,
    place,
    found.kind,
    initialSuggestedFolder,
    browseRoot,
    discoveryRound,
  ]);

  const copyState = useMemo(
    () =>
      deriveDestinationCopyState({
        connected,
        destName,
        discoverySupported,
        discoveryState: discovery.status,
        discoveryError: discovery.error,
        discoveryResult: discovery.result,
        registeredCopies: found,
        sourceLogicalProjectId: source.workspaceSettings?.logicalProject?.id ?? null,
      }),
    [
      connected,
      destName,
      discoverySupported,
      discovery.status,
      discovery.error,
      discovery.result,
      found,
      source.workspaceSettings?.logicalProject?.id,
    ],
  );

  // Fall back to server-discovered registered copies when destination shell cache hasn't synced yet.
  const effectiveFound = useMemo<ExistingCopy<RegisteredCopyItem>>(() => {
    if (found.kind !== "none") return found;
    if (copyState.kind !== "linked" && copyState.kind !== "registered-unlinked") return found;
    const items: RegisteredCopyItem[] = copyState.candidates
      .filter((item): item is ProjectCopyCandidate & { readonly projectId: ProjectId } =>
        Boolean(item.projectId),
      )
      .map((item) => ({
        id: item.projectId,
        environmentId: destination,
        title: item.projectTitle ?? title,
        workspaceRoot: item.canonicalPath,
        ...(item.logicalProjectId
          ? {
              workspaceSettings: {
                logicalProject: {
                  id: item.logicalProjectId,
                  title: item.projectTitle ?? title,
                },
              },
            }
          : copyState.kind === "linked" && source.workspaceSettings?.logicalProject
            ? {
                workspaceSettings: {
                  logicalProject: {
                    id: source.workspaceSettings.logicalProject.id,
                    title: source.workspaceSettings.logicalProject.title,
                  },
                },
              }
            : {}),
      }));
    if (items.length === 0) return found;
    if (items.length === 1) {
      return copyState.kind === "linked"
        ? { kind: "linked", copy: items[0]! }
        : { kind: "same-repository", copy: items[0]! };
    }
    return { kind: "several", copies: items };
  }, [found, copyState, destination, title, source.workspaceSettings?.logicalProject]);

  // Registered copies show immediately when already known in shell state or returned by discovery;
  // unregistered copies and checking/unavailable discovery states gate setup/clone (and offerAndScan).
  const copiesShown =
    connected &&
    effectiveFound.kind !== "none" &&
    !separate &&
    pendingAdoptLink === null &&
    (stage.kind === "comparing" || (!busy && stage.kind === "setup"));
  const checkingShown =
    connected &&
    discoverySupported &&
    !separate &&
    !chooseAnother &&
    !copiesShown &&
    stage.kind === "setup" &&
    pendingAdoptLink === null &&
    copyState.kind === "checking";
  const unavailableShown =
    !separate &&
    !chooseAnother &&
    !copiesShown &&
    stage.kind === "setup" &&
    pendingAdoptLink === null &&
    copyState.kind === "unavailable" &&
    (copyState.reason === "offline" || (connected && discoverySupported));
  const unregisteredShown =
    connected &&
    discoverySupported &&
    !separate &&
    !chooseAnother &&
    !copiesShown &&
    stage.kind === "setup" &&
    (pendingAdoptLink !== null ||
      copyState.kind === "unregistered" ||
      copyState.kind === "several");

  const existingViewBlocksSetup =
    copiesShown || checkingShown || unavailableShown || unregisteredShown;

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
    return () => {
      controller.abort();
      const current = offerRef.current;
      if (!current || current.applied) return;
      offerRef.current = null;
      void cancelCopy(latest.current.commands, {
        sourceEnvironmentId: source.environmentId,
        destinationEnvironmentId: current.destinationStarted ? destination : null,
        operationId: current.operationId,
        reason: "Add to another machine was closed.",
      });
    };
  }, [source.environmentId, destination]);

  useEffect(() => {
    setGuard({ busy: busy || childBusy });
  }, [busy, childBusy, setGuard]);

  const folderPath = folder.trim();
  const inspectionKey = JSON.stringify([folderPath, remoteUrl]);
  // Source scan and destination folder inspection wait until discovery confirms no existing
  // copy is shown or being adopted link-only (1543).
  const ready =
    connected &&
    checksSupported &&
    remoteUrl !== null &&
    !existingViewBlocksSetup &&
    stage.kind !== "comparing" &&
    !(stage.kind === "consolidate" && stage.fromCompare === true);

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

  /** Links a newly adopted destination project using its durable operationId and exact projectId. */
  const finishAdoptLink = async (pending: PendingAdoptLink) => {
    const outcome = await linkCopyAsWorkers(linkCommands, {
      kept: { environmentId: source.environmentId, projectId: source.id },
      joining: { environmentId: destination, projectId: pending.projectId },
      keptLabel: sourceName,
      joiningLabel: destName,
      newOperationId: () => pending.operationId,
    });
    if (outcome.status === "linked") {
      clearPendingCopyAdoption(pending.operationId);
      setPendingAdoptLink(null);
      invalidateProjectCopyCaches({
        sourceEnvironmentId: source.environmentId,
        sourceProjectId: source.id,
        destinationEnvironmentId: destination,
        destinationProjectId: pending.projectId,
      });
      try {
        await waitForProject(scopeProjectRef(destination, pending.projectId), 5_000);
      } catch {
        /* Project was already registered and linked; open it directly. */
      }
      onAdded({ environmentId: destination, projectId: pending.projectId });
      return;
    }
    setError(outcome.reason);
  };

  /** Registers an unregistered destination checkout link-only (no file copy) and links it (AC-03, AC-09). */
  const adoptCandidate = (candidate: ProjectCopyCandidate) =>
    run(async () => {
      if (!candidate.inspectionHandle || linkProblem !== null) return;
      const operationId = randomUUID();
      const res = await projectCopiesCommands.adopt({
        environmentId: destination,
        input: {
          operationId,
          inspectionHandle: candidate.inspectionHandle,
          title: source.title,
          expectedRevision: candidate.revision,
        },
      });
      if (res._tag === "Failure") {
        const cause = squashAtomCommandFailure(res);
        const code = projectCopiesErrorCode(cause);
        setError(classifyProjectCopiesError(cause, destName).message);
        if (
          code === "drifted" ||
          code === "identity-changed" ||
          code === "handle-expired" ||
          code === "handle-invalid" ||
          code === "missing-folder" ||
          code === "already-registered"
        ) {
          setDiscoveryRound((round) => round + 1);
        }
        return;
      }
      const adopted = res.value;
      const pending: PendingAdoptLink = {
        operationId,
        projectId: adopted.projectId,
        canonicalPath: adopted.canonicalPath,
      };
      // Persisted before linking so a reload or disconnect recovers the link against the same projectId.
      writePendingCopyAdoption({
        version: 1,
        operationId,
        source: { environmentId: source.environmentId, projectId: source.id },
        destination: {
          environmentId: destination,
          projectId: adopted.projectId,
          canonicalPath: adopted.canonicalPath,
        },
        createdAt: new Date().toISOString(),
      });
      setPendingAdoptLink(pending);
      await finishAdoptLink(pending);
    });

  const retryAdoptLink = () =>
    run(async () => {
      if (!pendingAdoptLink) return;
      await finishAdoptLink(pendingAdoptLink);
    });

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
      invalidateProjectCopyCaches({
        sourceEnvironmentId: source.environmentId,
        sourceProjectId: source.id,
        destinationEnvironmentId: destination,
        destinationProjectId: projectId,
      });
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
        secrets={stage.fromCompare ? [] : secrets}
        commands={commands}
        onBusyChange={setChildBusy}
        onApplied={() => {
          if (offerRef.current) offerRef.current.applied = true;
        }}
        onLinked={(projectId) => {
          invalidateProjectCopyCaches({
            sourceEnvironmentId: source.environmentId,
            sourceProjectId: source.id,
            destinationEnvironmentId: destination,
            destinationProjectId: projectId,
          });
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
      <>
        <AddToMachineCopies
          source={source}
          sourceName={sourceName}
          destName={destName}
          title={title}
          found={effectiveFound}
          linkProblem={linkProblem}
          error={error}
          {...(discovery.result?.candidates ? { candidates: discovery.result.candidates } : {})}
          sourceStatus={sourceStatus}
          onReviewDifferences={(copy) => {
            if (onReviewDifferences) {
              onReviewDifferences({ environmentId: copy.environmentId, projectId: copy.id });
              close();
            } else {
              setSyncReviewCopy(copy);
            }
          }}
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
        {syncReviewCopy && (
          <ProjectSyncDialog
            projectTitle={title}
            shown={{
              environmentId: source.environmentId,
              projectId: source.id,
              label: sourceName,
            }}
            shownBlocked={null}
            targets={[
              {
                machine: {
                  environmentId: syncReviewCopy.environmentId,
                  projectId: syncReviewCopy.id,
                  label: destName,
                },
                blocked: null,
              },
            ]}
            onClose={() => {
              setSyncReviewCopy(null);
              setDiscoveryRound((round) => round + 1);
            }}
            onCompare={(target) => {
              if (onCompareFiles) {
                onCompareFiles({
                  environmentId: target.environmentId,
                  projectId: target.projectId,
                });
                close();
                return;
              }
              const copyFolder = syncReviewCopy.workspaceRoot;
              setSyncReviewCopy(null);
              setStage({ kind: "comparing" });
              void run(async (signal) => {
                try {
                  const operationId = randomUUID();
                  const scanned = await offerAndScan(commands, {
                    source: { environmentId: source.environmentId, projectId: source.id },
                    destinationEnvironmentId: destination,
                    operationId,
                    ...(signal ? { signal } : {}),
                  });
                  offerRef.current = {
                    operationId,
                    destinationStarted: true,
                    applied: false,
                  };
                  const status = await startCopy(commands, {
                    offer: scanned.offer,
                    destinationEnvironmentId: destination,
                    targetFolder: copyFolder,
                    selection: addCopySelection("consolidate", copyIgnored),
                    ...(signal ? { signal } : {}),
                  });
                  setStage({
                    kind: "consolidate",
                    offer: scanned.offer,
                    summary: scanned.summary,
                    status,
                    fromCompare: true,
                  });
                } catch (cause) {
                  setStage({ kind: "setup" });
                  throw cause;
                }
              });
            }}
          />
        )}
      </>
    );

  if (checkingShown)
    return <ExistingProjectCheckingView title={title} destName={destName} onCancel={close} />;

  if (unavailableShown && copyState.kind === "unavailable")
    return (
      <ExistingProjectUnavailableView
        destName={destName}
        error={{ kind: copyState.reason, message: copyState.message }}
        busy={busy}
        {...(connected ? { onRetry: () => setDiscoveryRound((round) => round + 1) } : {})}
        onCancel={close}
      />
    );

  if (unregisteredShown && discovery.result) {
    const mode = copyState.kind === "unregistered" ? "single" : "several";
    const candidates =
      copyState.kind === "unregistered"
        ? [copyState.candidate]
        : copyState.kind === "several"
          ? copyState.candidates
          : discovery.result.candidates.filter((item) => item.registration === "unregistered");
    return (
      <ExistingProjectCopy
        title={title}
        sourceName={sourceName}
        destName={destName}
        destinationEnvironmentId={destination}
        sourceStatus={sourceStatus}
        mode={mode}
        candidates={candidates}
        result={discovery.result}
        linkProblem={linkProblem}
        busy={busy}
        error={error}
        pendingLink={pendingAdoptLink}
        onAdopt={(candidate) => void adoptCandidate(candidate)}
        onRetryLink={() => void retryAdoptLink()}
        onChooseAnother={() => {
          setError(null);
          setChooseAnother(true);
        }}
        onBrowseRoot={(picked) => {
          setError(null);
          setBrowseRoot(picked);
        }}
        onRecheck={() => {
          setError(null);
          setDiscoveryRound((round) => round + 1);
        }}
        onCancel={close}
      />
    );
  }

  const primary =
    plan?.kind === "consolidate" ? (
      <Button
        disabled={
          locked || !ready || !projectsListed || cloneLinkProblem !== null || scan.state !== "ready"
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

          {!blocker &&
            connected &&
            !discoverySupported &&
            effectiveFound.kind === "none" &&
            !separate && (
              <p
                className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
                data-slot="discovery-unsupported-notice"
              >
                {tx(
                  "Could not check {machine} for existing copies. Update Persi on {machine} to check before cloning.",
                  { machine: destName },
                )}
              </p>
            )}
          {!blocker && discovery.result && (
            <div className="space-y-2" data-slot="discovery-summary">
              <p className="text-xs text-muted-foreground">
                {chooseAnother
                  ? tx("Choose a different folder to clone into")
                  : copyState.kind === "occupied"
                    ? tx("This folder holds another project")
                    : !discovery.result.complete
                      ? tx("Search stopped before checking every folder")
                      : tx("No copy found in checked folders")}
              </p>
              <DiscoveryDetails
                result={discovery.result}
                busy={busy}
                onRecheck={() => {
                  setError(null);
                  setChooseAnother(false);
                  setDiscoveryRound((round) => round + 1);
                }}
              />
            </div>
          )}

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
              onBrowsePicked={(picked) => {
                if (!separate && !chooseAnother && discoverySupported) setBrowseRoot(picked);
              }}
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
          {separate || chooseAnother ? (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setError(null);
                setSeparate(false);
                setChooseAnother(false);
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
  readonly onBrowsePicked?: (picked: string) => void;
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
            onPick={(picked) => {
              props.onFolderChange(
                `${picked.replace(/[\\/]+$/u, "")}${picked.includes("\\") && !picked.includes("/") ? "\\" : "/"}${folderName}`,
              );
              props.onBrowsePicked?.(picked);
            }}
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
