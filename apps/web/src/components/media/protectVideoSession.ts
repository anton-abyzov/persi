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

export function protectActiveVideo(proceed: () => void) {
  const { active } = useViewerOverlayStore.getState();
  if (active) protectVideoSession(active.key, proceed);
  else proceed();
}

// Ignore competing requests while the user is deciding on the first one.
const asking = new WeakSet<Element>();
export async function mayDiscardVideo(key: string, editor: Element) {
  if (asking.has(editor)) return false;
  asking.add(editor);
  try {
    const confirmed = await requestConfirmDialog(
      "Discard this video session? Save your review and export before leaving.",
      { confirmLabel: "Discard session", variant: "destructive" },
    );
    const current = useViewerOverlayStore.getState();
    return Boolean(confirmed && current.active?.key === key && current.slot?.contains(editor));
  } finally {
    asking.delete(editor);
  }
}
