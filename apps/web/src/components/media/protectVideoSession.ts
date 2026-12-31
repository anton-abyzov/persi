import { mayDiscardVideo, useViewerOverlayStore } from "~/viewerOverlayStore";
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

/** Opens a saved edit in the viewer. `opened` runs once it takes the place of what was there. */
export function resumeVideoEdit(edit: VideoEdit, opened?: () => void) {
  const { active, close } = useViewerOverlayStore.getState();
  const show = () => {
    // What was there has been asked about, so the overlay has nothing to ask again.
    if (active) close(active.key);
    useResumedVideoEdit.getState().resume(edit);
    opened?.();
  };
  if (active) protectVideoSession(active.key, show);
  else show();
}
