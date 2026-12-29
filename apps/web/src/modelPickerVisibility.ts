// Elements that carry data-model-picker-content, registered by their ref.
// Keydown listeners ask on every key, so the answer comes from this set instead
// of a document-wide query. An element counts while it is in the document, which
// covers the popover's closing animation and a hidden Activity subtree (refs
// detach but the element stays in the document).
const modelPickerContentElements = new Set<Element>();

/** Ref for the element that renders data-model-picker-content. */
export function modelPickerContentElementRef(element: Element | null): void {
  if (element) modelPickerContentElements.add(element);
  // React passes null on unmount while the element is still in the document;
  // drop it once it has been removed so the set does not hold a dead subtree.
  else queueMicrotask(isModelPickerOpen);
}

/**
 * Model-picker visibility is already represented by the mounted popover.
 * Shortcut arbitration reads that source directly instead of mirroring it in
 * a second React or external store.
 */
export function isModelPickerOpen(): boolean {
  for (const element of modelPickerContentElements) {
    if (element.isConnected) return true;
    modelPickerContentElements.delete(element);
  }
  return false;
}
