import { scopeThreadRef } from "@specweave-studio/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@specweave-studio/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@specweave-studio/client-runtime/state/runtime";
import {
  CommandId,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type ServerConfig,
} from "@specweave-studio/contracts";
import { useRouter } from "@tanstack/react-router";
import { CheckIcon, LoaderCircleIcon, SearchIcon, XIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { create } from "zustand";

import { useComposerDraftStore } from "../composerDraftStore";
import { cn, newMessageId, newThreadId } from "../lib/utils";
import {
  readThreadShell,
  useProjects,
  useServerConfigs,
  useThreadShell,
  waitForThreadMoveOutcome,
} from "../state/entities";
import { useEnvironment } from "../state/environments";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useMachineNicknames } from "../studio/machineNickname";
import { isScratchMember } from "../studio/projectListVisibility";
import { useHostOffline } from "../studio/unreachableHosts";
import { buildThreadRouteParams } from "../threadRoutes";
import { ProjectFavicon } from "./ProjectFavicon";
import {
  filterMoveTargets,
  moveTargetSecondaryLabel,
  offlineMoveMessage,
  resolveMoveTargetIconProject,
  threadMoveKeepsThread,
  threadMoveStartsByDefault,
  threadMoveTargetLabels,
  threadMoveTargets,
} from "./threadMove.logic";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Label } from "./ui/label";
import { ScrollArea } from "./ui/scroll-area";
import { Textarea } from "./ui/textarea";
import { stackedThreadToast, toastManager } from "./ui/toast";

const SLOW_MOVE_NOTICE_MS = 2_500;

type Request = {
  readonly threadRef: ScopedThreadRef;
  readonly opener: HTMLElement | null;
  readonly resolve: () => void;
};
const useRequest = create<{ request: Request | null }>(() => ({ request: null }));

function findThreadSourceProject(
  thread: EnvironmentThreadShell | null,
  environmentId: EnvironmentId,
  projects: ReadonlyArray<EnvironmentProject>,
): EnvironmentProject | undefined {
  if (thread === null) return undefined;
  return projects.find(
    (project) => project.environmentId === environmentId && project.id === thread.projectId,
  );
}

function isThreadInChats(
  thread: EnvironmentThreadShell | null,
  environmentId: EnvironmentId,
  projects: ReadonlyArray<EnvironmentProject>,
  configs: ReadonlyMap<EnvironmentId, ServerConfig>,
): boolean {
  const source = findThreadSourceProject(thread, environmentId, projects);
  return (
    source !== undefined &&
    isScratchMember(source, (envId) => configs.get(envId)?.scratchWorkspaceRoot ?? null)
  );
}

function findReturnFocusTarget(opener: HTMLElement | null): HTMLElement | null {
  if (opener !== null && opener.isConnected && !opener.hasAttribute("disabled")) {
    return opener;
  }
  if (typeof document === "undefined") return null;
  const fallback = document.querySelector<HTMLElement>(
    "[aria-label='Thread breadcrumb'] button, [data-slot='composer-textarea'], textarea:not([disabled]), main button:not([disabled])",
  );
  return fallback !== null && fallback.isConnected ? fallback : null;
}

/**
 * Opens "Move to another project" for a thread. Resolves when the dialog closes,
 * whether or not the thread moved.
 */
export function requestThreadMove(threadRef: ScopedThreadRef): Promise<void> {
  const opener =
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  useRequest.getState().request?.resolve();
  return new Promise((resolve) => useRequest.setState({ request: { threadRef, opener, resolve } }));
}

const newMoveIds = () => ({
  commandId: CommandId.make(`move:${newThreadId()}`),
  targetThreadId: newThreadId(),
  messageId: newMessageId(),
});

type FailedRetry = {
  readonly targetProjectId: ProjectId;
  readonly frozenThread: EnvironmentThreadShell;
  readonly keepsThread: boolean;
  readonly ids: ReturnType<typeof newMoveIds>;
  readonly alsoInChats: boolean;
};

/**
 * Whether the failed move already took hold on the host, so only the same ids can finish it.
 * In place, the chat is in the target project. A restart marked the source as moved to its own
 * new thread, which also archives the source and can drop it from the live shells.
 */
function failedMoveLanded(retry: FailedRetry, live: EnvironmentThreadShell | null): boolean {
  if (!retry.keepsThread) {
    return live === null || live.movedTo?.threadId === retry.ids.targetThreadId;
  }
  return live !== null && live.projectId === retry.targetProjectId && live.movedTo == null;
}

function finish(options?: { readonly restoreFocus?: boolean }) {
  const request = useRequest.getState().request;
  useRequest.setState({ request: null });
  request?.resolve();
  if (options?.restoreFocus === false || request === null) return;
  const opener = request.opener;
  queueMicrotask(() => {
    findReturnFocusTarget(opener)?.focus();
  });
}

export function ThreadMoveDialogHost() {
  const request = useRequest((state) => state.request);
  useEffect(() => () => finish({ restoreFocus: false }), []);
  return request ? (
    <ThreadMoveDialog
      key={`${request.threadRef.environmentId}:${request.threadRef.threadId}`}
      threadRef={request.threadRef}
      opener={request.opener}
    />
  ) : null;
}

function ThreadMoveDialog({
  threadRef,
  opener,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly opener: HTMLElement | null;
}) {
  const id = useId();
  const listboxId = `${id}-project-listbox`;
  const searchInputId = `${id}-project-search`;
  const projectLabelId = `${id}-project-label`;
  const router = useRouter();
  const projects = useProjects();
  const configs = useServerConfigs();
  const offline = useHostOffline(threadRef.environmentId);
  const environment = useEnvironment(threadRef.environmentId);
  const machine = useMachineNicknames()(threadRef.environmentId, environment?.label ?? null);
  const readOpeningRequest = useOrchestrationCommand(threadEnvironment.readOpeningRequest, {
    reportFailure: false,
  });
  const moveToProject = useOrchestrationCommand(threadEnvironment.moveToProject, {
    reportFailure: false,
  });
  // A retry to the same project resumes the same move; another project is a new move.
  const [ids, setIds] = useState(newMoveIds);
  const [targetProjectId, setTargetProjectId] = useState<ProjectId | null>(null);
  const liveThreadShell = useThreadShell(threadRef);
  const [initialThread] = useState(() => liveThreadShell ?? readThreadShell(threadRef));
  const [submitting, setSubmitting] = useState(false);
  // Freeze the displayed shell while our own submission is in flight (or when a move already
  // landed before reporting failure, so the user can retry with the exact same commandId to
  // finish the remaining server steps, like access mode or stopping the source).
  const [frozenThread, setFrozenThread] = useState<ReturnType<typeof readThreadShell>>(null);
  const [failedRetry, setFailedRetry] = useState<FailedRetry | null>(null);
  const [staleRaceThread, setStaleRaceThread] = useState<{
    readonly thread: NonNullable<ReturnType<typeof readThreadShell>>;
    readonly seenLive: ReturnType<typeof readThreadShell>;
  } | null>(null);
  const activeFailedRetry =
    failedRetry !== null &&
    failedRetry.targetProjectId === targetProjectId &&
    failedMoveLanded(failedRetry, liveThreadShell)
      ? failedRetry
      : null;
  const resolvedLiveThread =
    activeFailedRetry !== null
      ? activeFailedRetry.frozenThread
      : staleRaceThread !== null && liveThreadShell === staleRaceThread.seenLive
        ? staleRaceThread.thread
        : (liveThreadShell ?? initialThread);
  const thread = submitting ? (frozenThread ?? resolvedLiveThread) : resolvedLiveThread;
  const targets = useMemo(
    () =>
      thread === null
        ? []
        : threadMoveTargets(
            thread,
            projects,
            (environmentId) => configs.get(environmentId)?.scratchWorkspaceRoot ?? null,
          ),
    [configs, projects, thread],
  );
  const supportsListing =
    configs.get(threadRef.environmentId)?.environment.capabilities.threadMoveToChats === true;
  const labels = useMemo(() => threadMoveTargetLabels(targets, projects), [projects, targets]);
  const iconProjects = useMemo(
    () =>
      new Map(
        targets.map((project) => [project.id, resolveMoveTargetIconProject(project, projects)]),
      ),
    [projects, targets],
  );
  const sourceProject = findThreadSourceProject(thread, threadRef.environmentId, projects);
  const fromChats = isThreadInChats(thread, threadRef.environmentId, projects, configs);
  const [query, setQuery] = useState("");
  const [highlightedId, setHighlightedId] = useState<ProjectId | null>(null);
  const target = targets.find((project) => project.id === targetProjectId) ?? null;
  const effectiveTargetProjectId = target?.id ?? null;
  // A chat outside every project has nothing to leave behind, so it moves as it is.
  const keepsThread =
    thread !== null && threadMoveKeepsThread(thread, fromChats, effectiveTargetProjectId);
  const [alsoInChats, setAlsoInChats] = useState(false);
  const effectiveAlsoInChats =
    activeFailedRetry !== null ? activeFailedRetry.alsoInChats : alsoInChats;
  const [text, setText] = useState("");
  const [attachmentCount, setAttachmentCount] = useState(0);
  const [startNowOverride, setStartNowOverride] = useState<boolean | null>(null);
  const startNow =
    startNowOverride ?? (thread === null ? false : threadMoveStartsByDefault(thread));
  const [slowMove, setSlowMove] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failedSubmit, setFailedSubmit] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef(new Map<string, HTMLDivElement>());
  const mountedRef = useRef(true);
  const slowTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const restoringFocusRef = useRef(true);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const keyboardNavRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (slowTimerRef.current !== null) {
        globalThis.clearTimeout(slowTimerRef.current);
        slowTimerRef.current = null;
      }
    };
  }, []);

  const filteredTargets = useMemo(
    () => filterMoveTargets(targets, labels, query),
    [labels, query, targets],
  );

  // Keep highlighted option aligned with the visible filtered list.
  const effectiveHighlightedId: ProjectId | null =
    filteredTargets.length === 0
      ? null
      : highlightedId !== null && filteredTargets.some((project) => project.id === highlightedId)
        ? highlightedId
        : effectiveTargetProjectId !== null &&
            filteredTargets.some((project) => project.id === effectiveTargetProjectId)
          ? effectiveTargetProjectId
          : (filteredTargets[0]?.id ?? null);

  // Only read the full thread projection when the restart composer needs an opening request.
  useEffect(() => {
    if (keepsThread) return;
    let cancelled = false;
    void readOpeningRequest({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }).then((result) => {
      if (cancelled || result._tag !== "Success" || result.value === null) return;
      const opening = result.value;
      setText((current) => (current.length === 0 ? opening.text : current));
      setAttachmentCount(opening.attachmentCount);
    });
    return () => {
      cancelled = true;
    };
  }, [keepsThread, readOpeningRequest, threadRef.environmentId, threadRef.threadId]);

  const selectTarget = (projectId: ProjectId) => {
    if (projectId !== effectiveTargetProjectId) {
      setIds(newMoveIds());
      setFailedRetry(null);
    }
    setTargetProjectId(projectId);
    setHighlightedId(projectId);
    setError(null);
    setFailedSubmit(false);
  };

  const moveHighlight = (nextId: ProjectId) => {
    keyboardNavRef.current = true;
    setHighlightedId(nextId);
    optionRefs.current.get(nextId)?.scrollIntoView?.({ block: "nearest" });
  };

  if (thread === null) return null;
  const request = text.trim();
  const canDismiss = !submitting || slowMove;

  const optionId = (projectId: ProjectId) => `${id}-project-option-${projectId}`;

  const submit = async (overrideTarget?: (typeof targets)[number]) => {
    if (submitting || offline) return;
    const chosenTarget = overrideTarget ?? target;
    if (chosenTarget === null) {
      setError("Choose the project this thread belongs to.");
      return;
    }
    const isChangingTarget =
      overrideTarget !== undefined && overrideTarget.id !== effectiveTargetProjectId;
    const liveShell = readThreadShell(threadRef);
    const liveThread = liveShell ?? thread;
    const isRetryingLanded =
      !isChangingTarget &&
      failedRetry !== null &&
      failedRetry.targetProjectId === chosenTarget.id &&
      failedMoveLanded(failedRetry, failedRetry.keepsThread ? liveThread : liveShell);
    const moveIds = isRetryingLanded ? failedRetry.ids : isChangingTarget ? newMoveIds() : ids;
    const moveAlsoInChats = isRetryingLanded ? failedRetry.alsoInChats : alsoInChats;
    if (isChangingTarget) {
      setIds(moveIds);
      setFailedRetry(null);
      setTargetProjectId(overrideTarget.id);
      setHighlightedId(overrideTarget.id);
    } else if (isRetryingLanded && moveIds !== ids) {
      setIds(moveIds);
    }
    const effectiveLiveThread = isRetryingLanded ? failedRetry.frozenThread : liveThread;
    const liveSourceProject = findThreadSourceProject(
      effectiveLiveThread,
      threadRef.environmentId,
      projects,
    );
    const liveFromChats = isThreadInChats(
      effectiveLiveThread,
      threadRef.environmentId,
      projects,
      configs,
    );
    const moveKeepsThread = threadMoveKeepsThread(
      effectiveLiveThread,
      liveFromChats,
      chosenTarget.id,
    );
    const chosenLabel = labels.get(chosenTarget.id)?.title ?? chosenTarget.title;
    if (!isRetryingLanded && liveThread.movedTo != null) {
      setFailedRetry(null);
      setStaleRaceThread({ thread: liveThread, seenLive: liveThreadShell });
      setError(`Already moved to "${liveThread.movedTo.title}".`);
      return;
    }
    if (!isRetryingLanded && liveThread.projectId === chosenTarget.id) {
      setFailedRetry(null);
      setStaleRaceThread({ thread: liveThread, seenLive: liveThreadShell });
      setTargetProjectId(null);
      setHighlightedId(null);
      setIds(newMoveIds());
      setError(`This thread is already in ${chosenLabel}.`);
      return;
    }
    if (keepsThread && !moveKeepsThread) {
      // Another client moved this chat into a project before React synced the form:
      // reveal the restart form and opening request instead of dead-ending or restarting blindly.
      setFailedRetry(null);
      setStaleRaceThread({ thread: liveThread, seenLive: liveThreadShell });
      setTargetProjectId(chosenTarget.id);
      setHighlightedId(chosenTarget.id);
      setIds(newMoveIds());
      setError(
        `This thread is now in ${liveSourceProject?.title ?? "another project"}. Moving it to ${chosenLabel} starts a new thread; review the opening request and confirm.`,
      );
      return;
    }
    if (!moveKeepsThread && startNow && request.length === 0) {
      setError("Write the request the new thread should start with, or leave it unstarted.");
      return;
    }
    setFrozenThread(effectiveLiveThread);
    setStaleRaceThread(null);
    setSubmitting(true);
    setSlowMove(false);
    setError(null);
    setFailedSubmit(false);
    if (slowTimerRef.current !== null) {
      globalThis.clearTimeout(slowTimerRef.current);
    }
    slowTimerRef.current = globalThis.setTimeout(() => {
      if (mountedRef.current) setSlowMove(true);
    }, SLOW_MOVE_NOTICE_MS);

    // The notice also covers the wait for the host's shell below, so the dialog stays closable.
    const clearSlowTimer = () => {
      if (slowTimerRef.current === null) return;
      globalThis.clearTimeout(slowTimerRef.current);
      slowTimerRef.current = null;
    };

    const result = await moveToProject({
      environmentId: threadRef.environmentId,
      input: {
        commandId: moveIds.commandId,
        threadId: threadRef.threadId,
        targetProjectId: chosenTarget.id,
        targetThreadId: moveIds.targetThreadId,
        keepsThread: moveKeepsThread,
        ...(moveAlsoInChats ? { listing: "chats" as const } : {}),
        ...(startNow && !moveKeepsThread
          ? { start: { messageId: moveIds.messageId, text: request } }
          : {}),
      },
    });
    if (result._tag === "Failure") {
      clearSlowTimer();
      if (isAtomCommandInterrupted(result)) {
        if (mountedRef.current) {
          setSubmitting(false);
          setFrozenThread(null);
          setSlowMove(false);
        }
        return;
      }
      const failure = squashAtomCommandFailure(result);
      const message = failure instanceof Error ? failure.message : "The thread could not be moved.";
      if (mountedRef.current) {
        setSubmitting(false);
        setFrozenThread(null);
        setSlowMove(false);
        setFailedRetry({
          targetProjectId: chosenTarget.id,
          frozenThread: effectiveLiveThread,
          keepsThread: moveKeepsThread,
          ids: moveIds,
          alsoInChats: moveAlsoInChats,
        });
        setError(message);
        setFailedSubmit(true);
        queueMicrotask(() => {
          if (mountedRef.current) searchInputRef.current?.focus();
        });
      } else {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Could not move to ${chosenLabel}`,
            description: message,
          }),
        );
      }
      return;
    }

    const movedRef = scopeThreadRef(threadRef.environmentId, moveIds.targetThreadId);
    // The server decides whether the thread moves as it is; read what actually landed.
    const outcome = await waitForThreadMoveOutcome({
      source: threadRef,
      moved: movedRef,
      projectId: chosenTarget.id,
      minSequence: result.value.sequence,
      timeoutMs: moveKeepsThread ? 1_500 : 5_000,
    });
    clearSlowTimer();
    const stillOpen = mountedRef.current;
    if (stillOpen) {
      setSubmitting(false);
      setFrozenThread(null);
      setFailedRetry(null);
      setSlowMove(false);
    }

    if (outcome === "kept" || (outcome === null && moveKeepsThread)) {
      if (stillOpen) finish({ restoreFocus: true });
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: `Moved to ${chosenLabel}`,
          description: "It keeps its conversation and folder.",
        }),
      );
      return;
    }

    if (!startNow && request.length > 0) {
      // The request waits in the new thread's composer for the user to send.
      useComposerDraftStore.getState().setPrompt(movedRef, request);
    }

    if (outcome === "restarted") {
      if (stillOpen) {
        restoringFocusRef.current = false;
        finish({ restoreFocus: false });
      }
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: `Moved to ${chosenLabel}`,
          description: startNow
            ? "It started over there as a new thread."
            : "The new thread is waiting for you there.",
        }),
      );
      if (stillOpen) {
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(movedRef),
        });
      }
      return;
    }

    // Restart confirmed by the server, but the new shell has not synced in yet.
    if (stillOpen) finish({ restoreFocus: true });
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: `Moved to ${chosenLabel}`,
        description: "The new thread will appear once the host finishes syncing.",
      }),
    );
  };

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      if (canDismiss) {
        event.preventDefault();
        finish({ restoreFocus: true });
      }
      return;
    }
    if (submitting) {
      if (event.key === "Enter") event.preventDefault();
      return;
    }
    if (filteredTargets.length === 0) {
      if (event.key === "Enter") {
        event.preventDefault();
      }
      return;
    }
    const currentIndex = filteredTargets.findIndex(
      (project) => project.id === effectiveHighlightedId,
    );
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = filteredTargets[(currentIndex + 1) % filteredTargets.length];
      if (next) moveHighlight(next.id);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      const prev =
        filteredTargets[(currentIndex - 1 + filteredTargets.length) % filteredTargets.length];
      if (prev) moveHighlight(prev.id);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      const first = filteredTargets[0];
      if (first) moveHighlight(first.id);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      const last = filteredTargets[filteredTargets.length - 1];
      if (last) moveHighlight(last.id);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const highlighted =
        filteredTargets.find((project) => project.id === effectiveHighlightedId) ?? null;
      if (highlighted === null) return;
      const highlightedKeepsThread = threadMoveKeepsThread(thread, fromChats, highlighted.id);
      if (highlightedKeepsThread) {
        void submit(highlighted);
      } else {
        selectTarget(highlighted.id);
      }
    }
  };

  const targetDisplayTitle = target ? (labels.get(target.id)?.title ?? target.title) : null;
  const highlightedKeepsThread =
    effectiveHighlightedId !== null
      ? threadMoveKeepsThread(thread, fromChats, effectiveHighlightedId)
      : keepsThread;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && canDismiss) finish({ restoreFocus: true });
      }}
    >
      <DialogPopup
        className="sm:max-w-lg"
        initialFocus={targets.length > 0 ? searchInputRef : undefined}
        finalFocus={() =>
          restoringFocusRef.current ? (findReturnFocusTarget(opener) ?? false) : false
        }
      >
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{fromChats ? "Move to a project" : "Move to another project"}</DialogTitle>
            <DialogDescription>
              {keepsThread
                ? `"${thread.title}" has no project. It moves as it is: it keeps its conversation and folder, and running work goes on.`
                : fromChats
                  ? `"${thread.title}" came out of another project, so it starts over as a new thread in this one.`
                  : `"${thread.title}" stops in ${sourceProject?.title ?? "this project"} and starts over as a new thread in the project you choose.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label id={projectLabelId} htmlFor={searchInputId}>
                    Project
                  </Label>
                  {targets.length > 0 ? (
                    <span className="text-2xs tabular-nums text-muted-foreground">
                      {query.trim().length > 0
                        ? `${filteredTargets.length} of ${targets.length}`
                        : `${targets.length} ${targets.length === 1 ? "project" : "projects"}`}
                    </span>
                  ) : null}
                </div>
                {targets.length === 0 ? (
                  <p className="rounded-lg border border-border bg-muted/25 px-3 py-4 text-center text-compact text-muted-foreground">
                    There is no other project on this machine to move it to.
                  </p>
                ) : (
                  <div className="overflow-hidden rounded-lg border border-border bg-background/60 shadow-xs">
                    <div className="flex items-center gap-2 border-b border-border/80 bg-muted/25 px-3 py-2">
                      <SearchIcon aria-hidden="true" className="size-4 shrink-0 text-icon-muted" />
                      <input
                        ref={searchInputRef}
                        id={searchInputId}
                        type="text"
                        value={query}
                        readOnly={submitting}
                        aria-disabled={submitting || undefined}
                        placeholder="Search projects…"
                        aria-labelledby={projectLabelId}
                        role="combobox"
                        aria-expanded={filteredTargets.length > 0}
                        aria-controls={filteredTargets.length > 0 ? listboxId : undefined}
                        aria-autocomplete="list"
                        aria-activedescendant={
                          effectiveHighlightedId !== null
                            ? optionId(effectiveHighlightedId)
                            : undefined
                        }
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(event) => {
                          if (submitting) return;
                          keyboardNavRef.current = true;
                          setQuery(event.target.value);
                          setError(null);
                        }}
                        onKeyDown={handleSearchKeyDown}
                        className={cn(
                          "min-w-0 flex-1 bg-transparent text-compact text-foreground outline-none placeholder:text-placeholder",
                          submitting && "opacity-60",
                        )}
                      />
                      {query.length > 0 ? (
                        <button
                          type="button"
                          aria-label="Clear search"
                          disabled={submitting}
                          onClick={() => {
                            setQuery("");
                            searchInputRef.current?.focus();
                          }}
                          className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <XIcon className="size-3.5" aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                    <ScrollArea className="max-h-60" viewportTabIndex={-1}>
                      {filteredTargets.length === 0 ? (
                        <div
                          role="status"
                          aria-live="polite"
                          className="flex flex-col items-center gap-1.5 px-3 py-6 text-center"
                        >
                          <p className="text-compact text-muted-foreground">
                            No projects match &ldquo;{query.trim()}&rdquo;
                          </p>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              setQuery("");
                              searchInputRef.current?.focus();
                            }}
                          >
                            Clear search
                          </Button>
                        </div>
                      ) : (
                        <div
                          id={listboxId}
                          role="listbox"
                          aria-label="Projects"
                          className="flex flex-col gap-0.5 p-1.5"
                        >
                          {filteredTargets.map((project) => {
                            const label = labels.get(project.id);
                            const displayTitle = label?.title ?? project.title;
                            const secondary = moveTargetSecondaryLabel(project, label);
                            const iconProject = iconProjects.get(project.id) ?? project;
                            const isSelected = project.id === effectiveTargetProjectId;
                            const isHighlighted = project.id === effectiveHighlightedId;
                            return (
                              <div
                                key={project.id}
                                ref={(node) => {
                                  if (node) optionRefs.current.set(project.id, node);
                                  else optionRefs.current.delete(project.id);
                                }}
                                id={optionId(project.id)}
                                role="option"
                                aria-selected={isSelected}
                                data-highlighted={isHighlighted ? "" : undefined}
                                data-selected={isSelected ? "" : undefined}
                                onPointerMove={(event) => {
                                  if (submitting) return;
                                  const prev = lastPointerRef.current;
                                  const moved =
                                    prev !== null &&
                                    (prev.x !== event.clientX || prev.y !== event.clientY);
                                  lastPointerRef.current = {
                                    x: event.clientX,
                                    y: event.clientY,
                                  };
                                  if (moved) {
                                    keyboardNavRef.current = false;
                                  }
                                  if (
                                    !keyboardNavRef.current &&
                                    moved &&
                                    highlightedId !== project.id
                                  ) {
                                    setHighlightedId(project.id);
                                  }
                                }}
                                onMouseDown={(event) => {
                                  // Keep keyboard focus in the search combobox while selecting.
                                  event.preventDefault();
                                }}
                                onClick={() => {
                                  if (!submitting) selectTarget(project.id);
                                }}
                                onDoubleClick={() => {
                                  if (submitting || offline) return;
                                  if (threadMoveKeepsThread(thread, fromChats, project.id)) {
                                    void submit(project);
                                  }
                                }}
                                className={cn(
                                  "flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5 text-compact transition-colors select-none",
                                  submitting && "pointer-events-none opacity-60",
                                  isSelected && isHighlighted
                                    ? "bg-gold-surface text-foreground ring-1 ring-inset ring-gold/40"
                                    : isSelected
                                      ? "bg-gold-surface text-foreground"
                                      : isHighlighted
                                        ? "bg-accent/70 text-foreground"
                                        : "text-foreground hover:bg-accent/50",
                                )}
                              >
                                <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background/80">
                                  <ProjectFavicon project={iconProject} className="size-4" />
                                </span>
                                <span className="min-w-0 flex-1 truncate font-medium">
                                  {displayTitle}
                                </span>
                                {secondary ? (
                                  <span className="max-w-[42%] shrink-0 truncate text-xs text-muted-foreground">
                                    {secondary}
                                  </span>
                                ) : null}
                                <CheckIcon
                                  aria-hidden="true"
                                  className={cn(
                                    "size-4 shrink-0 text-gold-strong transition-opacity",
                                    isSelected ? "opacity-100" : "opacity-0",
                                  )}
                                />
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </ScrollArea>
                    <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/20 px-3 py-1.5 text-2xs text-muted-foreground">
                      <span>
                        ↑↓ Navigate · ↵ {highlightedKeepsThread ? "Move" : "Select"} · Esc Close
                      </span>
                      {targetDisplayTitle ? (
                        <span className="truncate font-medium text-foreground">
                          {targetDisplayTitle}
                        </span>
                      ) : null}
                    </div>
                  </div>
                )}
              </div>
              {keepsThread ? (
                <p className="text-xs text-muted-foreground">
                  From then on it runs with that project's settings and memory. It leaves Chats and
                  is listed with the project's threads.
                </p>
              ) : (
                <>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={`${id}-request`}>Opening request</Label>
                    <Textarea
                      id={`${id}-request`}
                      value={text}
                      rows={5}
                      onChange={(event) => {
                        setText(event.target.value);
                        setError(null);
                      }}
                      placeholder="What the new thread should do"
                    />
                    {attachmentCount > 0 ? (
                      <p className="text-xs text-muted-foreground">
                        {attachmentCount === 1
                          ? "Its attachment stays with this thread. Attach it again in the new one."
                          : `Its ${attachmentCount} attachments stay with this thread. Attach them again in the new one.`}
                      </p>
                    ) : null}
                  </div>
                  <label className="flex items-start gap-2 text-sm">
                    <Checkbox
                      checked={startNow}
                      onCheckedChange={(checked) => {
                        setStartNowOverride(checked === true);
                        setError(null);
                      }}
                    />
                    <span className="flex flex-col gap-0.5">
                      <span>Start it there now</span>
                      <span className="text-xs text-muted-foreground">
                        Otherwise the request waits in the new thread's composer, and nothing runs
                        until you send it.
                      </span>
                    </span>
                  </label>
                  <ul className="list-disc space-y-1 ps-5 text-xs text-muted-foreground">
                    <li>
                      Nothing carries over: no conversation, file changes, worktree, project memory
                      or sign-ins. Files it changed stay in the folder it works in now.
                    </li>
                    <li>
                      Its running turn and delegated tasks stop, and queued messages are discarded.
                      Linked pull requests stay with this thread.
                    </li>
                    <li>
                      This thread is archived with a link to the new one, keeps its history and
                      takes no new messages.
                    </li>
                  </ul>
                </>
              )}
              {supportsListing ? (
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    checked={effectiveAlsoInChats}
                    disabled={submitting || activeFailedRetry !== null}
                    onCheckedChange={(checked) => {
                      if (submitting || activeFailedRetry !== null) return;
                      setAlsoInChats(checked === true);
                      setIds(newMoveIds());
                    }}
                  />
                  <span className="flex flex-col gap-0.5">
                    <span>Also keep it in Chats</span>
                    <span className="text-xs text-muted-foreground">
                      It belongs to the project and stays in your Chats list too.
                    </span>
                  </span>
                </label>
              ) : null}
              {submitting && slowMove ? (
                <div
                  role="status"
                  aria-live="polite"
                  className="flex items-start gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2.5 text-xs text-muted-foreground"
                >
                  <LoaderCircleIcon
                    aria-hidden="true"
                    className="mt-0.5 size-3.5 shrink-0 animate-spin text-gold-strong"
                  />
                  <span>
                    Still moving{targetDisplayTitle ? ` to ${targetDisplayTitle}` : ""}… waiting for
                    the host to confirm. You can close this window and keep working.
                  </span>
                </div>
              ) : null}
              {offline || error ? (
                <p
                  role="alert"
                  className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-compact text-destructive-foreground"
                >
                  {offline ? offlineMoveMessage(machine) : error}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={!canDismiss}
              onClick={() => finish({ restoreFocus: true })}
            >
              {submitting && slowMove ? "Close" : "Cancel"}
            </Button>
            <Button type="submit" disabled={submitting || offline || target === null}>
              {submitting
                ? "Moving…"
                : failedSubmit && targetDisplayTitle
                  ? `Retry move to ${targetDisplayTitle}`
                  : targetDisplayTitle
                    ? `Move to ${targetDisplayTitle}`
                    : "Move"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
