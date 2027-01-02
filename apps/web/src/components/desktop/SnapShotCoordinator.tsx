import {
  COMPOSER_DRAFT_MAX_ATTACHMENTS,
  type DesktopPendingSnapShot,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ScopedThreadRef,
  type ScopedProjectRef,
  type EnvironmentId,
  ComposerDraftKey,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGES,
} from "@specweave-studio/contracts";
import { parseScopedThreadKey } from "@specweave-studio/client-runtime/environment";
import { useCallback, useEffect, useRef } from "react";
import { useLocation, useParams, useRouter, useSearch } from "@tanstack/react-router";
import { useSettingsProjectGroups } from "../settings/useSettingsProjectGroups";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useUnreachableHosts } from "../../studio/unreachableHosts";
import { parseProjectWorkspaceSearch } from "../../studio/projectPaneThreads";
import { getProjectCoordinatorComposer } from "../../studio/projectCoordinatorComposer";
import {
  durableComposerDrafts,
  durableTargetForStoreKey,
  snapshotOfThreadDraft,
} from "../../lib/durableComposerDraftBindings";
import { createIndexedDbDraftJournal } from "../../lib/durableComposerDraftJournal";
import type { DurableDraftSnapshot, DurableDraftTarget } from "../../lib/durableComposerDrafts";
import {
  SNAP_SHOT_CONVERSATION_FOCUS_EVENT,
  isCoordinatorSnapShotTarget,
  resolveProjectSnapShotTarget,
  sameSnapShotTarget,
  snapShotReturnHref,
  type SnapShotTarget,
} from "./snapShotTarget";

import {
  DraftId,
  type PersistedComposerImageAttachment,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useClientSettings, useLegacySidebarEnabled } from "../../hooks/useSettings";
import { useScratchProject } from "../../hooks/useScratchProject";
import { readProjects, readThreadShell } from "../../state/entities";
import { compressImageToByteLimit, dataUrlToFile } from "../../lib/imageCompression";
import { resolveThreadActionProjectRef } from "../../lib/chatThreadActions";
import {
  beginSnapShotAnimation,
  dismissAllSnapShotAnimations,
  dismissSnapShotAnimation,
  finishSnapShotAnimation,
  getPendingSnapShotAnimations,
  updateSnapShotAnimationSource,
  waitForSnapShotAnimationDestination,
} from "../../lib/snapShotAnimation";
import { resizeSnapShotSource } from "../../lib/snapShotSource";
import { playSnapShotSound } from "../../lib/snapShotSound";
import {
  dispatchSnapShotComposerFocus,
  getDesktopSnapShotBridge,
  type DesktopSnapShotBridge,
} from "../../lib/desktopSnapShot";
import { readFileAsDataUrl } from "../ChatView.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";

type CaptureTarget = SnapShotTarget;

/** The desktop app marks a capture whose own window is gone (ipc/methods/snapShot.ts). */
type WaitingSnapShot = DesktopPendingSnapShot & { readonly recovered?: boolean };

const OFFER_WINDOW_TITLE_MAX_LENGTH = 80;

function describeRecoveredSnapShot({ source }: DesktopPendingSnapShot): string {
  const title =
    source.windowTitle.length > OFFER_WINDOW_TITLE_MAX_LENGTH
      ? `${source.windowTitle.slice(0, OFFER_WINDOW_TITLE_MAX_LENGTH)}…`
      : source.windowTitle;
  const taken = new Date(source.capturedAt).toLocaleString(undefined, {
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return `${title ? `${source.appName}: ${title}` : source.appName}. Taken ${taken}. Attach it to the open chat, or delete it.`;
}

export function resolveExistingSnapShotTarget(
  target: CaptureTarget,
  routeThreadRef: ScopedThreadRef | null,
): CaptureTarget | null {
  const store = useComposerDraftStore.getState();
  if (isCoordinatorSnapShotTarget(target)) {
    return readProjects().some(
      (p) =>
        p.environmentId === target.projectRef.environmentId && p.id === target.projectRef.projectId,
    )
      ? target
      : null;
  }
  if (typeof target === "string") {
    const draftSession = store.getDraftSession(target);
    if (draftSession?.promotedTo) return draftSession.promotedTo;
    return draftSession ? target : null;
  }
  const targetIsCurrentRoute =
    routeThreadRef !== null &&
    routeThreadRef.environmentId === target.environmentId &&
    routeThreadRef.threadId === target.threadId;
  return targetIsCurrentRoute ||
    store.getDraftSessionByRef(target) !== null ||
    readThreadShell(target) !== null
    ? target
    : null;
}

const NEXT_PAINT_FALLBACK_MS = 100;

export async function beginSnapShotAnimationWhenReady(
  id: string,
  target: Promise<CaptureTarget | null>,
  pendingStarts: Set<string>,
): Promise<void> {
  pendingStarts.add(id);
  try {
    const resolvedTarget = await target;
    if (
      pendingStarts.delete(id) &&
      resolvedTarget &&
      !isCoordinatorSnapShotTarget(resolvedTarget)
    ) {
      beginSnapShotAnimation(id, resolvedTarget);
    }
  } finally {
    pendingStarts.delete(id);
  }
}

export function dismissFailedSnapShot(
  id: string | undefined,
  soundedIds: Set<string>,
  pendingStarts: Set<string>,
): void {
  if (id) {
    pendingStarts.delete(id);
    soundedIds.delete(id);
    void dismissSnapShotAnimation(id);
  } else {
    pendingStarts.clear();
    soundedIds.clear();
    dismissAllSnapShotAnimations();
  }
}

export function resolveSnapShotTargetOnce(
  resolutionRef: { current: Promise<CaptureTarget | null> | null },
  resolveTarget: () => Promise<CaptureTarget | null>,
): Promise<CaptureTarget | null> {
  if (resolutionRef.current) return resolutionRef.current;
  const resolution = resolveTarget().finally(() => {
    if (resolutionRef.current === resolution) resolutionRef.current = null;
  });
  resolutionRef.current = resolution;
  return resolution;
}

// A capture keeps its destination even after its animation unmounts or the window blurs.
export function resolveSnapShotDeliveryTarget(
  targets: Map<string, Promise<CaptureTarget | null>>,
  id: string,
  resolveTarget: () => Promise<CaptureTarget | null>,
): Promise<CaptureTarget | null> {
  const existing = targets.get(id);
  if (existing) return existing;
  const target = resolveTarget().catch(() => null);
  targets.set(id, target);
  void target.then((resolved) => {
    if (!resolved && targets.get(id) === target) targets.delete(id);
  });
  return target;
}

async function afterNextPaint(): Promise<void> {
  await new Promise<void>((resolve) => {
    const fallback = window.setTimeout(resolve, NEXT_PAINT_FALLBACK_MS);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        window.clearTimeout(fallback);
        resolve();
      });
    });
  });
}

/** How long delivery waits for the draft to reach the disk. Other captures wait behind it. */
const JOURNAL_WAIT_MS = 5_000;
/** How soon a draft that cannot be journaled yet is looked at again. */
const JOURNAL_RETRY_MS = 3_000;
/**
 * How many minutes a capture outlives an image that left its draft. A send may still be on its
 * way, and one that fails puts the image back (`holdTimeoutMs` in lib/durableComposerDrafts.ts).
 * Minutes that Persi was awake: a send makes no progress while the computer sleeps.
 */
const SEND_SETTLE_MINUTES = 10;
const MINUTE_MS = 60_000;
/** Outlives a reload of this window, so that no image is attached twice by itself. */
const KEPT_STORAGE_KEY = "studio:kept-snap-shots";

/** A capture attached in this run whose file is still needed. */
interface KeptSnapShot {
  /** The project whose coordinator composer it went to, if it did. */
  readonly projectRef: ScopedProjectRef | null;
  /**
   * It was attached before this window (re)loaded. If its image is missing now, the reload may
   * have lost it or the message it was in, so the capture is offered and never deleted by itself.
   */
  readonly uncertain?: boolean;
  /** The person chose Attach, so a failure is followed by a new offer. */
  readonly chosen?: boolean;
  /** Saving its draft failed. */
  failed?: boolean;
  /** Not in the last list of captures: deleted, or its file could not be read just then. */
  unlisted?: boolean;
  /** Its draft is not journaled yet: a message is being sent, or the chat was not opened. */
  waiting?: boolean;
  /** Since its image left the draft: the minutes counted, and when the last one was. */
  gone?: { minutes: number; at: number };
}

function readKeptSnapShots(): Map<string, KeptSnapShot> {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(KEPT_STORAGE_KEY) ?? "[]") as Array<
      [string, ScopedProjectRef | null]
    >;
    return new Map(
      saved.map(([id, ref]) => {
        const valid = typeof ref?.environmentId === "string" && typeof ref.projectId === "string";
        return [id, { projectRef: valid ? ref : null, uncertain: true }];
      }),
    );
  } catch {
    return new Map();
  }
}

function writeKeptSnapShots(kept: ReadonlyMap<string, KeptSnapShot>): void {
  try {
    window.sessionStorage.setItem(
      KEPT_STORAGE_KEY,
      JSON.stringify([...kept].map(([id, { projectRef }]) => [id, projectRef])),
    );
  } catch {
    // Only a reload needs it.
  }
}

interface DraftPlace {
  readonly target: CaptureTarget;
  /** Its journal record, or null when the journal cannot keep this image. */
  readonly durable: DurableDraftTarget | null;
  readonly snapshot: DurableDraftSnapshot;
}

function findInCoordinator(id: string, projectRef: ScopedProjectRef): DraftPlace | null {
  const { environmentId, projectId } = projectRef;
  const draft = getProjectCoordinatorComposer(environmentId, projectId).getSnapshot();
  if (!draft.attachments.some((item) => item.id === id)) return null;
  return {
    target: { kind: "coordinator", projectRef },
    durable: { environmentId, key: ComposerDraftKey.make(`coordinator:${projectId}`) },
    snapshot: {
      prompt: draft.prompt,
      attachments: draft.attachments.flatMap((item) =>
        item.file
          ? [
              {
                id: item.id,
                type: item.type,
                name: item.name,
                mimeType: item.mimeType,
                sizeBytes: item.sizeBytes,
                file: item.file,
                ...(item.type === "image" && item.source ? { source: item.source } : {}),
              },
            ]
          : [],
      ),
    },
  };
}

/** The draft that shows this capture now. `projectRef`: the coordinator it went to, if known. */
function findCapturedImage(id: string, projectRef?: ScopedProjectRef | null): DraftPlace | null {
  if (projectRef) return findInCoordinator(id, projectRef);
  const { draftsByThreadKey, draftThreadsByThreadKey } = useComposerDraftStore.getState();
  for (const [storeKey, draft] of Object.entries(draftsByThreadKey)) {
    if (!draft.images.some((image) => image.id === id)) continue;
    const snapshot = snapshotOfThreadDraft(draft);
    const index = snapshot.attachments.findIndex((attachment) => attachment.id === id);
    return {
      target: parseScopedThreadKey(storeKey) ?? DraftId.make(storeKey),
      snapshot,
      // Some thread ids have characters a journal key does not allow, and the journal keeps only
      // the first attachments of a very full draft.
      durable:
        index >= 0 && index < COMPOSER_DRAFT_MAX_ATTACHMENTS
          ? durableTargetForStoreKey(storeKey, (key) => draftThreadsByThreadKey[key]?.environmentId)
          : null,
    };
  }
  for (const project of readProjects()) {
    const { environmentId, id: projectId } = project;
    const place = findInCoordinator(id, { environmentId, projectId });
    if (place) return place;
  }
  return null;
}

type JournalState = "saved" | "gone" | "waiting" | "failed";

/**
 * Whether the journal on disk holds this image as its draft shows it.
 * - "saved": it does.
 * - "gone": the image was sent or removed, and the journal has no such copy. Or it moved to a
 *   draft without a journal.
 * - "waiting": not yet. Nothing is journaled while an earlier message is being sent, or before
 *   a chat was opened: its journal and host may hold a message that its composer does not show.
 * - "failed": it could not be written or read, or that took too long.
 * `added`: the image was attached just now. That is an edit, so it may be written at once.
 */
async function checkJournal(
  id: string,
  current: () => DraftPlace | null,
  added = false,
): Promise<JournalState> {
  const journal = createIndexedDbDraftJournal();
  if (!journal) return "failed";
  const imageIn = (snapshot: DurableDraftSnapshot | undefined) =>
    snapshot?.attachments.find((attachment) => attachment.id === id);
  let expired = false;
  const check = async (): Promise<JournalState> => {
    let place = current();
    // First only read: scheduling counts as an edit, and could replace a newer copy on the host.
    for (let attempt = 0; place?.durable; attempt += 1) {
      const { durable, snapshot } = place;
      if (attempt === 1) durableComposerDrafts.schedule(durable, snapshot);
      if (attempt === 2) durableComposerDrafts.journalAgain(durable, snapshot);
      await durableComposerDrafts.journalSettled();
      if (expired) return "failed";
      const entry = await journal.read(durable.key);
      if (expired) return "failed";
      place = current();
      // A new chat became a thread meanwhile, and its draft moved along.
      if (place && place.durable?.key !== durable.key) {
        attempt = -1;
        continue;
      }
      const image = imageIn(snapshot);
      const copy =
        entry?.environmentId === durable.environmentId ? imageIn(entry.snapshot) : undefined;
      if (
        copy &&
        copy.sizeBytes === image?.sizeBytes &&
        JSON.stringify(copy.source) === JSON.stringify(image.source)
      )
        return "saved";
      if (!place) return "gone";
      if (!added && !durableComposerDrafts.isReconciled(durable.key)) return "waiting";
      if (attempt > 0 && durableComposerDrafts.isHeld(durable.key)) return "waiting";
      if (attempt === 2) return "failed";
    }
    return "gone";
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      check().catch(() => "failed" as const),
      new Promise<"failed">((resolve) => {
        timer = setTimeout(() => resolve("failed"), JOURNAL_WAIT_MS);
      }),
    ]);
    // An image that was sent or removed meanwhile is no error.
    return result === "failed" && !current() ? "gone" : result;
  } finally {
    expired = true;
    clearTimeout(timer);
  }
}

/**
 * Attaches a capture. It is deleted ("delivered") only once its draft is on disk. With "kept" and
 * "waiting" it is attached, or was already sent or removed, but only the capture itself is safe
 * on disk. `again`: a draft already had the image, so it is only saved, never attached.
 * `onAttached` runs as soon as the image is in the draft.
 */
export async function deliverSnapShot(
  bridge: DesktopSnapShotBridge,
  item: DesktopPendingSnapShot,
  target: CaptureTarget,
  focus = true,
  again = false,
  onAttached: () => void = () => undefined,
): Promise<DeliveryResult> {
  const store = useComposerDraftStore.getState();
  updateSnapShotAnimationSource(item.id, item.source);
  const capture = await bridge.readSnapShot(item.id);
  const original = dataUrlToFile(capture.dataUrl, capture.name, capture.mimeType);
  const compressed = await compressImageToByteLimit(original, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);
  if (!compressed.ok) {
    finishSnapShotAnimation(item.id);
    throw new Error("The captured window is too large to attach.");
  }
  const file = compressed.file;
  const source = resizeSnapShotSource(capture.source, compressed.imageSize);
  const dataUrl = compressed.recompressed ? await readFileAsDataUrl(file) : capture.dataUrl;
  if (isCoordinatorSnapShotTarget(target)) {
    const { environmentId, projectId } = target.projectRef;
    const composer = getProjectCoordinatorComposer(environmentId, projectId);
    const attachments = composer.getSnapshot().attachments;
    if (!attachments.some(({ id }) => id === capture.id)) {
      if (again) return finishDelivery(bridge, capture.id, "gone");
      if (
        attachments.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS ||
        attachments.filter((item) => item.type === "image").length >= PROVIDER_SEND_TURN_MAX_IMAGES
      )
        throw new Error("Remove an attachment, then try this capture again.");
      composer.setAttachments([
        ...attachments,
        {
          type: "image",
          id: capture.id,
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          previewUrl: dataUrl,
          file,
          source,
        },
      ]);
    }
    onAttached();
    const saved = await checkJournal(
      capture.id,
      () => findInCoordinator(capture.id, target.projectRef),
      !again,
    );
    if (saved === "failed")
      throw new Error("The captured window could not be saved to the project draft.");
    finishSnapShotAnimation(capture.id);
    return finishDelivery(bridge, capture.id, saved);
  }
  const alreadyAttached =
    store.getComposerDraft(target)?.images.some(({ id }) => id === capture.id) ?? false;
  // Sent or removed while the file was read.
  if (again && !alreadyAttached) return finishDelivery(bridge, capture.id, "gone");
  if (
    !alreadyAttached &&
    !store.addImage(target, {
      type: "image",
      id: capture.id,
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      previewUrl: dataUrl,
      file,
      source,
    })
  ) {
    throw new Error("Remove an attachment, then try this capture again.");
  }
  onAttached();
  const persisted: PersistedComposerImageAttachment = {
    id: capture.id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    dataUrl,
    source,
  };
  const persistedAttachments =
    store
      .getComposerDraft(target)
      ?.persistedAttachments.filter((attachment) => attachment.id !== capture.id) ?? [];
  await store.syncPersistedAttachments(target, [...persistedAttachments, persisted]);
  // Gone already: the person sent or removed it, so there is nothing left to save.
  const attached = findCapturedImage(capture.id);
  if (
    attached &&
    // Not `target`: a new chat may have become a thread meanwhile.
    !isCoordinatorSnapShotTarget(attached.target) &&
    !store
      .getComposerDraft(attached.target)
      ?.persistedAttachments.some(({ id }) => id === capture.id)
  ) {
    throw new Error("The captured window could not be saved to the draft.");
  }
  // The check above reads localStorage, which reaches the disk some time later.
  const saved = attached?.durable
    ? await checkJournal(capture.id, () => findCapturedImage(capture.id), !again)
    : "gone";
  if (saved === "failed") throw new Error("The captured window could not be saved to the draft.");

  // Reveal the attachment under the flying capture before the desktop tears the overlay down,
  // otherwise the tile is missing for the frames between the landing and its first paint.
  if (getPendingSnapShotAnimations().some((animation) => animation.id === capture.id)) {
    await afterNextPaint();
    await waitForSnapShotAnimationDestination(capture.id).catch(() => undefined);
    finishSnapShotAnimation(capture.id);
    await afterNextPaint();
  }
  const result = await finishDelivery(bridge, capture.id, saved);
  if (focus) dispatchSnapShotComposerFocus();
  return result;
}

type DeliveryResult = "delivered" | "kept" | "waiting";

async function finishDelivery(
  bridge: DesktopSnapShotBridge,
  id: string,
  saved: Exclude<JournalState, "failed">,
): Promise<DeliveryResult> {
  if (saved === "saved") {
    await bridge.acknowledgeSnapShot(id);
    return "delivered";
  }
  // Acknowledging would also have taken the flying capture down.
  finishSnapShotAnimation(id);
  await bridge.dismissSnapShotAnimation?.(id).catch(() => undefined);
  return saved === "waiting" ? "waiting" : "kept";
}

/** A global capture without an existing chat starts an independent chat on the chosen machine. */
export async function resolveNewSnapShotTarget(input: {
  readonly legacy: boolean;
  readonly projectRef: ScopedProjectRef | null;
  readonly scratchEnvironmentId: (preferred: EnvironmentId | null) => EnvironmentId | null;
  readonly startScratchThread: (
    environmentId: EnvironmentId,
  ) => Promise<{ readonly draftId: DraftId } | null>;
  readonly openThread: (
    projectRef: ScopedProjectRef,
  ) => Promise<{ readonly draftId: DraftId } | null>;
}): Promise<DraftId | null> {
  if (input.legacy)
    return input.projectRef ? ((await input.openThread(input.projectRef))?.draftId ?? null) : null;
  const environmentId = input.scratchEnvironmentId(input.projectRef?.environmentId ?? null);
  return environmentId ? ((await input.startScratchThread(environmentId))?.draftId ?? null) : null;
}

export function SnapShotCoordinator() {
  const legacy = useLegacySidebarEnabled();
  const { scratchEnvironmentId, startScratchThread } = useScratchProject();
  const {
    activeDraftThread,
    activeThread,
    defaultProjectRef,
    handleNewThread,
    routeDraftId,
    routeThreadRef: legacyRouteThreadRef,
  } = useHandleNewThread();
  const location = useLocation();
  const router = useRouter();
  const { projectKey } = useParams({ strict: false });
  const search = useSearch({
    strict: false,
    select: (value) => parseProjectWorkspaceSearch(value as Record<string, unknown>),
  });
  const groups = useSettingsProjectGroups();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const unreachable = useUnreachableHosts();
  const lastViewed = useClientSettings((settings) => settings.projectCoordinatorMachines);
  const projectTarget = projectKey
    ? resolveProjectSnapShotTarget({
        group: groups.find((group) => group.projectKey === projectKey),
        search,
        lastViewed: lastViewed[projectKey],
        primaryEnvironmentId,
        unreachable,
      })
    : null;
  const coordinatorTarget = projectKey
    ? resolveProjectSnapShotTarget({
        group: groups.find((group) => group.projectKey === projectKey),
        search: search.checkout ? { checkout: search.checkout } : {},
        lastViewed: lastViewed[projectKey],
        primaryEnvironmentId,
        unreachable,
      })
    : null;
  const routeThreadRef =
    legacyRouteThreadRef ??
    (projectTarget &&
    typeof projectTarget !== "string" &&
    !isCoordinatorSnapShotTarget(projectTarget)
      ? projectTarget
      : null);
  const captureSound = useClientSettings((settings) =>
    settings.snapShotPlaySound ? settings.snapShotSound : null,
  );
  const animateCaptures = useClientSettings((settings) => settings.snapShotAnimations);
  const captureTargetsRef = useRef(new Map<string, Promise<CaptureTarget | null>>());
  const lastTargetRef = useRef<CaptureTarget | null>(null);
  const lastTargetHrefRef = useRef<string | null>(null);
  const captureLocationsRef = useRef(
    new Map<string, { requestedHref: string; returnHref: string | null }>(),
  );
  const locationRef = useRef(location);
  locationRef.current = location;
  const targetResolutionRef = useRef<Promise<CaptureTarget | null> | null>(null);
  const drainingRef = useRef<Promise<void> | null>(null);
  const rerunRequestedRef = useRef(false);
  const soundedCaptureIdsRef = useRef(new Set<string>());
  const pendingAnimationStartsRef = useRef(new Set<string>());

  // Window-local and scoped to the conversation route. Settings keeps the last
  // destination, while another project, checkout or thread invalidates pane focus.
  const conversationKey = JSON.stringify([
    projectKey,
    coordinatorTarget,
    routeThreadRef,
    routeDraftId,
  ]);
  const focusedTargetRef = useRef<{ key: string; target: CaptureTarget } | null>(null);
  // A chat outside any project is another conversation too; Settings is not one.
  if (
    (projectKey || routeThreadRef || routeDraftId) &&
    focusedTargetRef.current?.key !== conversationKey
  ) {
    focusedTargetRef.current = null;
  }
  const focusedTarget =
    focusedTargetRef.current?.key === conversationKey ? focusedTargetRef.current.target : null;
  const currentTarget = focusedTarget ?? routeThreadRef ?? routeDraftId ?? projectTarget;
  const currentTargetRef = useRef<CaptureTarget | null>(currentTarget);
  currentTargetRef.current = currentTarget;
  if (projectKey && !currentTarget) {
    lastTargetRef.current = null;
    lastTargetHrefRef.current = null;
  }
  if (currentTarget) {
    lastTargetRef.current = currentTarget;
    lastTargetHrefRef.current = location.href;
  }

  useEffect(() => {
    if (!projectKey) return;
    const rememberPane = (event: Event) => {
      const element = event.target as Element | null;
      const pane = element?.closest?.("[data-project-pane]")?.getAttribute("data-project-pane");
      const target =
        pane === "coordinator" ? coordinatorTarget : pane === "threads" ? routeThreadRef : null;
      if (!target) return;
      focusedTargetRef.current = { key: conversationKey, target };
      currentTargetRef.current = target;
      lastTargetRef.current = target;
      lastTargetHrefRef.current = location.href;
    };
    // Pointer selection and keyboard input express conversation intent. Background
    // renders and programmatic autofocus must not select the other pane.
    let tabNavigation = false;
    let tabReset: ReturnType<typeof setTimeout> | undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      rememberPane(event);
      tabNavigation = event.key === "Tab" || event.key === "F6";
      clearTimeout(tabReset);
      // Browser Tab focus changes occur after keydown, before the next task.
      tabReset = setTimeout(() => {
        tabNavigation = false;
      }, 0);
    };
    const onFocus = (event: FocusEvent) => {
      if (tabNavigation) rememberPane(event);
      tabNavigation = false;
    };
    document.addEventListener(SNAP_SHOT_CONVERSATION_FOCUS_EVENT, rememberPane, true);
    document.addEventListener("pointerdown", rememberPane, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocus, true);
    return () => {
      document.removeEventListener(SNAP_SHOT_CONVERSATION_FOCUS_EVENT, rememberPane, true);
      document.removeEventListener("pointerdown", rememberPane, true);
      clearTimeout(tabReset);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocus, true);
    };
  }, [conversationKey, projectKey, coordinatorTarget, routeThreadRef, location.href]);

  const resolveTarget = useCallback(async (): Promise<CaptureTarget | null> => {
    if (projectKey && !currentTarget) return null;
    const lastTarget = lastTargetRef.current;
    if (lastTarget) {
      const existingTarget = resolveExistingSnapShotTarget(lastTarget, routeThreadRef);
      if (existingTarget) {
        lastTargetRef.current = existingTarget;
        return existingTarget;
      }
      lastTargetRef.current = null;
    }
    const projectRef = resolveThreadActionProjectRef({
      activeDraftThread,
      activeThread: activeThread ?? undefined,
      defaultProjectRef,
      handleNewThread,
    });
    const target = await resolveNewSnapShotTarget({
      legacy,
      projectRef,
      scratchEnvironmentId,
      startScratchThread,
      openThread: handleNewThread,
    });
    if (target) lastTargetRef.current = target;
    return target;
  }, [
    activeDraftThread,
    activeThread,
    defaultProjectRef,
    handleNewThread,
    routeThreadRef,
    projectKey,
    currentTarget,
    legacy,
    scratchEnvironmentId,
    startScratchThread,
  ]);

  const resolveCaptureTarget = useCallback(
    () => resolveSnapShotTargetOnce(targetResolutionRef, resolveTarget),
    [resolveTarget],
  );

  const playCaptureSound = useCallback(
    (id: string) => {
      if (!captureSound || soundedCaptureIdsRef.current.has(id)) return;
      soundedCaptureIdsRef.current.add(id);
      try {
        playSnapShotSound(captureSound);
      } catch {}
    },
    [captureSound],
  );

  // A recovered capture waits for the person: one offer at a time, and a closed offer
  // stays closed until the next launch.
  const offerRef = useRef<{ readonly id: string; readonly toastId: string } | null>(null);
  const offerCountRef = useRef(0);
  const declinedIdsRef = useRef(new Set<string>());
  // Each accepted capture with the read that began when the person chose Attach.
  const acceptedRef = useRef(new Map<string, ReturnType<DesktopSnapShotBridge["readSnapShot"]>>());
  // They are never attached again by themselves.
  const keptRef = useRef<Map<string, KeptSnapShot> | null>(null);
  keptRef.current ??= readKeptSnapShots();
  const kept = keptRef.current;
  // Drains that no person asked for skip these, or their sound and error would keep repeating.
  const failedIdsRef = useRef(new Set<string>());
  const coordinatorsRef = useRef(new Map<string, () => void>());
  const wakeRef = useRef<{ at: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const resolveCaptureTargetRef = useRef(resolveCaptureTarget);
  resolveCaptureTargetRef.current = resolveCaptureTarget;
  // Work still under way after an unmount starts nothing new. Unattached captures stay on disk.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const drainRef = useRef<(quiet?: boolean) => Promise<void>>(async () => undefined);

  const withdrawOffer = useCallback(() => {
    const offer = offerRef.current;
    if (!offer) return;
    offerRef.current = null;
    toastManager.close(offer.toastId);
  }, []);

  const offerRecoveredSnapShot = useCallback(
    (bridge: DesktopSnapShotBridge, item: DesktopPendingSnapShot) => {
      const { id } = item;
      // A new id for every offer. Reusing one while its card is still leaving keeps the new
      // card off screen, and then no other capture could be offered either.
      const toastId = `snap-shot-recovered-${id}-${++offerCountRef.current}`;
      const isOpen = () => offerRef.current?.toastId === toastId;
      offerRef.current = { id, toastId };
      toastManager.add({
        ...stackedThreadToast({
          type: "info",
          title: "A snapshot was never attached",
          description: describeRecoveredSnapShot(item),
          timeout: 0,
          actionProps: {
            children: "Attach",
            onClick: () => {
              if (!isOpen()) return;
              withdrawOffer();
              // Read now, not when its turn comes: the read restarts its 7 days on disk, and
              // Persi may quit while another capture is still being attached.
              const read = bridge.readSnapShot(id);
              // Delivery awaits the same read and reports its failure.
              read.catch(() => undefined);
              acceptedRef.current.set(id, read);
              captureLocationsRef.current.set(id, {
                requestedHref: locationRef.current.href,
                returnHref: lastTargetHrefRef.current,
              });
              // Pin the conversation on screen now; delivery may wait for another capture.
              void resolveSnapShotDeliveryTarget(
                captureTargetsRef.current,
                id,
                resolveCaptureTargetRef.current,
              );
              void drainRef.current();
            },
          },
          data: {
            // Only a click on the card's close button runs this. `onClose` below also runs when
            // code closes the card, so it is no proof that the person saw the offer.
            onClose: () => {
              if (!isOpen()) return;
              // Not noted: the capture just stays, and is offered again on the next launch.
              void bridge.markSnapShotOffered?.(id).catch(() => undefined);
            },
            secondaryActionProps: {
              children: "Delete",
              onClick: () => {
                if (!isOpen()) return;
                withdrawOffer();
                void bridge
                  .acknowledgeSnapShot(id)
                  .catch((error: unknown) => {
                    toastManager.add(
                      stackedThreadToast({
                        type: "error",
                        title: "Snapshot could not be deleted",
                        description: error instanceof Error ? error.message : "Try again.",
                      }),
                    );
                  })
                  .finally(() => void drainRef.current());
              },
            },
          },
        }),
        id: toastId,
        onClose: () => {
          if (!isOpen()) return;
          offerRef.current = null;
          declinedIdsRef.current.add(id);
          void drainRef.current();
        },
      });
    },
    [withdrawOffer],
  );

  useEffect(() => withdrawOffer, [withdrawOffer]);

  /** Notices a kept image that is sent or removed, or comes back because the send failed. */
  const noticeKept = useCallback(() => {
    for (const [id, { failed, gone, projectRef, uncertain, unlisted, waiting }] of kept) {
      if (unlisted) continue;
      const place = findCapturedImage(id, projectRef);
      const found = place !== null;
      const key = place?.durable?.key;
      // One whose image came back after a reload must not stay on offer. One that lost its image
      // because opening the chat brought its earlier draft back is offered.
      const changed = uncertain
        ? found
          ? (!failed && offerRef.current?.id === id) ||
            // Its chat was opened, so it can be saved now.
            (waiting &&
              key &&
              durableComposerDrafts.isReconciled(key) &&
              !durableComposerDrafts.isHeld(key))
          : Boolean(waiting)
        : found === Boolean(gone);
      if (changed) {
        void drainRef.current(true);
        return;
      }
    }
  }, [kept]);

  const watchCoordinator = useCallback(
    ({ environmentId, projectId }: ScopedProjectRef) => {
      const key = JSON.stringify([environmentId, projectId]);
      if (!mountedRef.current || coordinatorsRef.current.has(key)) return;
      const composer = getProjectCoordinatorComposer(environmentId, projectId);
      coordinatorsRef.current.set(key, composer.subscribe(noticeKept));
    },
    [noticeKept],
  );

  const keepSnapShot = useCallback(
    (id: string, entry: KeptSnapShot | null) => {
      if (entry) kept.set(id, entry);
      else kept.delete(id);
      if (entry?.projectRef) watchCoordinator(entry.projectRef);
      writeKeptSnapShots(kept);
    },
    [kept, watchCoordinator],
  );

  /** Looks at the captures again after this time, or sooner. */
  const drainIn = useCallback((ms: number) => {
    if (!mountedRef.current) return;
    const at = Date.now() + ms;
    if (wakeRef.current && wakeRef.current.at <= at) return;
    clearTimeout(wakeRef.current?.timer);
    const timer = setTimeout(() => {
      wakeRef.current = null;
      void drainRef.current(true);
    }, ms);
    wakeRef.current = { at, timer };
  }, []);

  /** Whether this capture is in a draft, sent or removed, so that nothing more is done now. */
  const settleKeptSnapShot = useCallback(
    async (bridge: DesktopSnapShotBridge, id: string): Promise<boolean> => {
      const entry = kept.get(id);
      const place = findCapturedImage(id, entry?.projectRef);
      const acknowledge = () =>
        bridge.acknowledgeSnapShot(id).then(
          () => keepSnapShot(id, null),
          () => undefined,
        );
      if (place) {
        delete entry?.gone;
        if (!entry?.failed && offerRef.current?.id === id) withdrawOffer();
        // No journal for this draft: until the image is sent or removed, the capture is its only
        // copy that is safe on disk. That also holds for one attached before a restart.
        if (!place.durable) {
          if (!entry || entry.uncertain) keepSnapShot(id, { projectRef: null });
          return true;
        }
        if (!entry?.waiting) return false;
        const state = await checkJournal(id, () => findCapturedImage(id, entry.projectRef));
        if (state === "failed") {
          delete entry.waiting;
          return false;
        }
        if (state === "saved") await acknowledge();
        else {
          const sending = durableComposerDrafts.isHeld(place.durable.key);
          drainIn(sending ? JOURNAL_RETRY_MS : MINUTE_MS);
        }
        return true;
      }
      if (!entry || entry.uncertain) {
        delete entry?.waiting;
        return false;
      }
      if (offerRef.current?.id === id) withdrawOffer();
      const now = Date.now();
      entry.gone ??= { minutes: 0, at: now };
      if (now - entry.gone.at >= MINUTE_MS) {
        entry.gone = { minutes: entry.gone.minutes + 1, at: now };
      }
      if (entry.gone.minutes >= SEND_SETTLE_MINUTES) await acknowledge();
      else drainIn(MINUTE_MS);
      return true;
    },
    [drainIn, keepSnapShot, kept, withdrawOffer],
  );

  useEffect(() => {
    const coordinators = coordinatorsRef.current;
    const unsubscribe = useComposerDraftStore.subscribe((state, before) => {
      if (state.draftsByThreadKey !== before.draftsByThreadKey) noticeKept();
    });
    for (const { projectRef } of kept.values()) if (projectRef) watchCoordinator(projectRef);
    return () => {
      unsubscribe();
      for (const stop of coordinators.values()) stop();
      coordinators.clear();
      clearTimeout(wakeRef.current?.timer);
      wakeRef.current = null;
    };
  }, [kept, noticeKept, watchCoordinator]);

  const drain = useCallback(
    async (quiet?: boolean) => {
      const bridge = getDesktopSnapShotBridge();
      if (!bridge || !mountedRef.current) return;
      if (!quiet) failedIdsRef.current.clear();
      if (drainingRef.current) {
        rerunRequestedRef.current = true;
        return drainingRef.current;
      }

      const operation = (async () => {
        do {
          rerunRequestedRef.current = false;
          const pending: ReadonlyArray<WaitingSnapShot> = await bridge.listPendingSnapShots();
          if (!mountedRef.current) return;
          if (!pending.some((item) => item.id === offerRef.current?.id)) withdrawOffer();
          for (const [id, entry] of kept) {
            entry.unlisted = !pending.some((item) => item.id === id);
          }
          for (const id of acceptedRef.current.keys()) {
            if (pending.some((item) => item.id === id)) continue;
            acceptedRef.current.delete(id);
            captureTargetsRef.current.delete(id);
            captureLocationsRef.current.delete(id);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Snapshot could not be attached",
                description: "Its file is missing or damaged. Take the snapshot again.",
              }),
            );
          }
          for (const item of pending) {
            if (!acceptedRef.current.has(item.id) && (await settleKeptSnapShot(bridge, item.id))) {
              continue;
            }
            if (!mountedRef.current) return;
            if (failedIdsRef.current.has(item.id)) continue;
            const known = kept.get(item.id);
            const place = findCapturedImage(item.id, known?.projectRef);
            const accepted = acceptedRef.current.has(item.id);
            // The person decides about these. A normal capture is attached by itself, but only once.
            const byChoice = Boolean(
              item.recovered || known?.uncertain || known?.chosen || accepted,
            );
            // One already in a draft was attached before a restart or reload, and only needs saving.
            if (byChoice && !accepted && (!place || known?.failed)) {
              if (!offerRef.current && !declinedIdsRef.current.has(item.id)) {
                offerRecoveredSnapShot(bridge, item);
              }
              continue;
            }
            // Attaching failed: forget the choice, so the capture is offered again.
            const offerAgain = () => {
              if (!byChoice) {
                failedIdsRef.current.add(item.id);
                return;
              }
              acceptedRef.current.delete(item.id);
              captureTargetsRef.current.delete(item.id);
              captureLocationsRef.current.delete(item.id);
              rerunRequestedRef.current = true;
            };
            if (!byChoice) playCaptureSound(item.id);
            const capturedTarget = place
              ? null
              : await resolveSnapShotDeliveryTarget(
                  captureTargetsRef.current,
                  item.id,
                  resolveCaptureTarget,
                );
            if (!mountedRef.current) return;
            // A draft that already has the image gets no second copy, and no other draft gets one.
            const target =
              place?.target ??
              (capturedTarget
                ? resolveExistingSnapShotTarget(capturedTarget, routeThreadRef)
                : null);
            if (!target) {
              await dismissSnapShotAnimation(item.id);
              soundedCaptureIdsRef.current.delete(item.id);
              offerAgain();
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Snapshot taken, but no project is available",
                  description: byChoice
                    ? "Add a project, then attach the snapshot."
                    : "Add a project, then capture the window again.",
                }),
              );
              continue;
            }

            const projectRef = isCoordinatorSnapShotTarget(target) ? target.projectRef : null;
            if (place && !known) keepSnapShot(item.id, { projectRef, uncertain: true });
            try {
              const captureLocation = captureLocationsRef.current.get(item.id);
              const read = acceptedRef.current.get(item.id);
              const result = await deliverSnapShot(
                read ? { ...bridge, readSnapShot: () => read } : bridge,
                item,
                target,
                false,
                place !== null,
                // At once, not when delivery ends: the window may reload before that.
                () => {
                  if (!place) keepSnapShot(item.id, { projectRef, chosen: byChoice });
                },
              );
              const entry = kept.get(item.id);
              if (result === "delivered") keepSnapShot(item.id, null);
              else {
                if (entry) {
                  delete entry.failed;
                  entry.waiting = result === "waiting";
                }
                // It may have been sent or removed already.
                rerunRequestedRef.current = true;
              }
              if (!mountedRef.current) return;
              // A recovered capture never lands out of sight: open the conversation it went to.
              const outOfSight =
                byChoice &&
                captureLocation?.requestedHref === router.state.location.href &&
                !sameSnapShotTarget(currentTargetRef.current, target);
              const href = !captureLocation
                ? null
                : outOfSight
                  ? captureLocation.returnHref
                  : snapShotReturnHref(
                      captureLocation.requestedHref,
                      router.state.location.href,
                      captureLocation.returnHref,
                    );
              if (href) await router.navigate({ href });
              await afterNextPaint();
              if (
                sameSnapShotTarget(currentTargetRef.current, target) &&
                !isCoordinatorSnapShotTarget(target)
              )
                dispatchSnapShotComposerFocus();
              captureLocationsRef.current.delete(item.id);
              captureTargetsRef.current.delete(item.id);
              acceptedRef.current.delete(item.id);
              soundedCaptureIdsRef.current.delete(item.id);
            } catch (error) {
              const entry = kept.get(item.id);
              if (entry) {
                entry.failed = true;
                delete entry.waiting;
              }
              await dismissSnapShotAnimation(item.id);
              soundedCaptureIdsRef.current.delete(item.id);
              offerAgain();
              // It was attached, and sent or removed since. That is no error.
              const wasAttached = place !== null || (entry !== undefined && !entry.uncertain);
              if (wasAttached && !findCapturedImage(item.id, projectRef)) {
                failedIdsRef.current.delete(item.id);
                rerunRequestedRef.current = true;
                continue;
              }
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Snapshot failed",
                  description: `Capture ${item.id}: ${
                    error instanceof Error ? error.message : "Try the capture again."
                  }`,
                }),
              );
            }
          }
        } while (rerunRequestedRef.current);
      })()
        .catch((error: unknown) => {
          dismissAllSnapShotAnimations();
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Snapshot failed",
              description: error instanceof Error ? error.message : "Try the capture again.",
            }),
          );
        })
        .finally(() => {
          drainingRef.current = null;
        });
      drainingRef.current = operation;
      return operation;
    },
    [
      offerRecoveredSnapShot,
      keepSnapShot,
      kept,
      settleKeptSnapShot,
      playCaptureSound,
      resolveCaptureTarget,
      routeThreadRef,
      router,
      withdrawOffer,
    ],
  );
  drainRef.current = drain;

  useEffect(() => {
    const bridge = getDesktopSnapShotBridge();
    if (!bridge) return;
    // Quiet: this also runs again when the open chat changes.
    void drain(true);
    const unsubscribe = bridge.onSnapShotEvent((event) => {
      switch (event.type) {
        case "requested": {
          captureLocationsRef.current.set(event.id, {
            requestedHref: locationRef.current.href,
            returnHref: lastTargetHrefRef.current,
          });
          const current = lastTargetRef.current;
          const target = current ? resolveExistingSnapShotTarget(current, routeThreadRef) : null;
          // Creating a new draft would navigate the renderer before a self-capture finishes.
          // Pin existing drafts now; create a destination after acquisition when none exists.
          if (target) {
            void resolveSnapShotDeliveryTarget(captureTargetsRef.current, event.id, () =>
              Promise.resolve(target),
            );
          }
          return;
        }
        case "started": {
          playCaptureSound(event.id);
          if (animateCaptures && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            void beginSnapShotAnimationWhenReady(
              event.id,
              resolveSnapShotDeliveryTarget(
                captureTargetsRef.current,
                event.id,
                resolveCaptureTarget,
              ),
              pendingAnimationStartsRef.current,
            );
          }
          return;
        }
        case "ready":
          void drain();
          return;
        case "failed": {
          if (event.id) {
            captureTargetsRef.current.delete(event.id);
            captureLocationsRef.current.delete(event.id);
          }
          dismissFailedSnapShot(
            event.id,
            soundedCaptureIdsRef.current,
            pendingAnimationStartsRef.current,
          );
          void bridge.getSnapShotState().then((state) => {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Snapshot failed",
                description: state.message ?? "Try the capture again.",
              }),
            );
          });
          return;
        }
        case "shortcut-changed":
          return;
      }
    });
    return unsubscribe;
  }, [animateCaptures, drain, playCaptureSound, resolveCaptureTarget, routeThreadRef]);

  useEffect(() => {
    const dismissOnBlur = () => {
      pendingAnimationStartsRef.current.clear();
      dismissAllSnapShotAnimations();
    };
    const drainOnFocus = () => void drain();
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") dismissOnBlur();
      else void drain();
    };
    window.addEventListener("blur", dismissOnBlur);
    window.addEventListener("focus", drainOnFocus);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("blur", dismissOnBlur);
      window.removeEventListener("focus", drainOnFocus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [drain]);

  return null;
}
