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
  const resumed = useResumedVideoEdit.getState();
  const show = () => {
    resumed.resume(edit);
    opened?.();
  };
  const { active } = useViewerOverlayStore.getState();
  // The overlay asks when another viewer takes it. A resumed edit that replaces
  // another resumed one is the same viewer, so it has to ask here.
  if (resumed.edit && active) protectVideoSession(active.key, show);
  else show();
}
