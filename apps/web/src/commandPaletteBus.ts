import type { EnvironmentId, PullRequestLinkedThreadsResult } from "@specweave-studio/contracts";

export interface CommandPaletteLinkedThreads {
  readonly environmentId: EnvironmentId;
  readonly threads: PullRequestLinkedThreadsResult["threads"];
}

// Tiny event bus allowing components to programmatically open the command palette
// without owning its React state.
const COMMAND_PALETTE_OPEN_EVENT = "studio:open-command-palette";

export interface CommandPaletteOpenDetail {
  readonly open?: "add-project" | "new-assistant" | "new-thread-in" | "whiteboards";
  /** An explicit add-project target never falls back to the local machine. */
  readonly environmentId?: EnvironmentId;
  readonly query?: string;
  readonly linkedThreads?: CommandPaletteLinkedThreads;
}

export function openCommandPalette(detail?: CommandPaletteOpenDetail): void {
  window.dispatchEvent(
    new CustomEvent(COMMAND_PALETTE_OPEN_EVENT, detail ? { detail } : undefined),
  );
}

export function onOpenCommandPalette(
  listener: (detail: CommandPaletteOpenDetail) => void,
): () => void {
  const handler = (event: Event) => {
    listener((event as CustomEvent<CommandPaletteOpenDetail>).detail ?? {});
  };
  window.addEventListener(COMMAND_PALETTE_OPEN_EVENT, handler);
  return () => window.removeEventListener(COMMAND_PALETTE_OPEN_EVENT, handler);
}

// Elements that carry data-command-palette, registered by their ref. Keydown
// listeners ask on every key, so the answer comes from this set instead of a
// document-wide query. An element counts while it is in the document, which
// covers the closing animation (the popup stays mounted until it ends) and a
// hidden Activity subtree (refs detach but the element stays in the document).
const commandPaletteElements = new Set<Element>();

/** Ref for the element that renders data-command-palette. */
export function commandPaletteElementRef(element: Element | null): void {
  if (element) commandPaletteElements.add(element);
  // React passes null on unmount while the element is still in the document;
  // drop it once it has been removed so the set does not hold a dead subtree.
  else queueMicrotask(isCommandPaletteOpen);
}

/** Read at event time so consumers do not subscribe to transient dialog state. */
export function isCommandPaletteOpen(): boolean {
  for (const element of commandPaletteElements) {
    if (element.isConnected) return true;
    commandPaletteElements.delete(element);
  }
  return false;
}
