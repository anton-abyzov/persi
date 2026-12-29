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
  void requestConfirmDialog(
    "Discard this video session? Save your review and export before leaving.",
    { confirmLabel: "Discard session", variant: "destructive" },
  )?.then((confirmed) => {
    const current = useViewerOverlayStore.getState();
    if (confirmed && current.active?.key === key && current.slot?.contains(editor)) proceed();
  });
}
