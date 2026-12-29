import { requestConfirmDialog } from "../../confirmDialog";
import { useViewerOverlayStore } from "~/viewerOverlayStore";

// An artifact selection replaces the active viewer without calling its close
// button. Ask before doing either, while the original editor is still mounted.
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

export async function mayDiscardVideo(key: string, editor: Element) {
  const confirmed = await requestConfirmDialog(
    "Discard this video session? Save your review and export before leaving.",
    { confirmLabel: "Discard session", variant: "destructive" },
  );
  const current = useViewerOverlayStore.getState();
  return Boolean(confirmed && current.active?.key === key && current.slot?.contains(editor));
}
