import { mediaReferenceFileName } from "@specweave-studio/client-runtime/media-reference";
import { isQuickAskWindow } from "~/lib/projectWindow";
import { mayDiscardVideo, useViewerOverlayStore } from "~/viewerOverlayStore";
import type { ExpandedImageItem } from "../chat/ExpandedImagePreview";
import type { MediaActionSource } from "./MediaActions";
import { useResumedVideoEdit, type VideoEdit } from "./videoEdits";

// Close the editor or its overlay only while the confirmed session still owns it.
export function protectVideoSession(key: string, proceed: () => void) {
  const { active, slot } = useViewerOverlayStore.getState();
  if (active?.key !== key) return;
  const editor = slot?.querySelector?.("[data-unsaved-video]");
  if (!editor) {
    proceed();
    return;
  }
  void mayDiscardVideo(key, editor).then((allowed) => {
    if (allowed) proceed();
  });
}

/**
 * Opens the shell's editor in front of the viewer that is open, which stays
 * there to go back to. An edit in progress is saved first and makes way.
 */
function showInEditor(show: () => void) {
  const { active, slot, leave } = useViewerOverlayStore.getState();
  if (!active || !slot?.querySelector?.("[data-unsaved-video]")) {
    show();
    return;
  }
  protectVideoSession(active.key, () => {
    // It has been asked about, so the overlay has nothing to ask again.
    leave(active.key);
    show();
  });
}

/** Opens a saved edit in the viewer. `opened` runs once it takes the place of what was there. */
export function resumeVideoEdit(edit: VideoEdit, opened?: () => void) {
  showInEditor(() => {
    useResumedVideoEdit.getState().resume(edit);
    opened?.();
  });
}

/** The quick pop-up's window has no viewer, so nothing in it offers the editor. */
export const hasVideoEditor = () => !isQuickAskWindow();

/** A video as the editor takes it, or null when its file is not one the app reads, as on a web page. */
export function editableVideo(source: MediaActionSource | undefined): ExpandedImageItem | null {
  if (!source?.asset || !hasVideoEditor()) return null;
  const name = (source.reference && mediaReferenceFileName(source.reference)) || source.name;
  return { src: source.src, name, type: "video", autoPlay: false, actionsSource: source };
}

/**
 * Opens a video in the editor from wherever it is shown. `opened` runs once the
 * editor takes over, for a dialog that has to close then.
 */
export function editVideo(
  item: ExpandedImageItem,
  options: {
    readonly origin?: string | undefined;
    readonly opened?: (() => void) | undefined;
  } = {},
) {
  const asset = item.actionsSource?.asset;
  const threadRef =
    asset && "threadId" in asset.resource
      ? { environmentId: asset.environmentId, threadId: asset.resource.threadId }
      : (useViewerOverlayStore.getState().active?.threadRef ?? null);
  showInEditor(() => {
    useResumedVideoEdit.getState().pick({ item, threadRef, origin: options.origin });
    options.opened?.();
  });
}
