import { useLayoutEffect, useSyncExternalStore } from "react";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { parseProjectWorkspaceSearch, type ProjectWorkspaceSearch } from "./projectPaneThreads";

const STORAGE_KEY = "studio:project-return:v1";
const CHANGED = "studio:project-return-changed";
const LIMIT = 100;
// The sidebar group is the navigation identity. Exact checkout and thread environment
// live in the value: returning to a group must not substitute its default machine.
const keyOf = (projectKey: string) => JSON.stringify([projectKey]);
function snapshot(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? "{}";
  } catch {
    return "{}";
  }
}
function entries(raw: string): Record<string, ProjectWorkspaceSearch> {
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, ProjectWorkspaceSearch>)
      : {};
  } catch {
    return {};
  }
}
function subscribe(listener: () => void) {
  window.addEventListener(CHANGED, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(CHANGED, listener);
    window.removeEventListener("storage", listener);
  };
}
/** A sidebar return only. Ordinary project links continue to mean overview. */
export function projectReturnSearch(
  projectKey: string,
  checkout?: string,
  raw = snapshot(),
): ProjectWorkspaceSearch {
  const saved = entries(raw)[keyOf(projectKey)];
  const parsed =
    saved && typeof saved === "object" ? parseProjectWorkspaceSearch({ ...saved }) : {};
  const destinationCheckout = parsed.checkout ?? checkout;
  return {
    ...(destinationCheckout ? { checkout: destinationCheckout } : {}),
    ...(parsed.thread
      ? {
          thread: parsed.thread,
          ...(parsed.threadEnvironment ? { threadEnvironment: parsed.threadEnvironment } : {}),
          restoreThread: true,
        }
      : {}),
  };
}
// Keep in step with the one-pane layout in shell.css.
export function useSingleProjectPane() {
  return useMediaQuery("(max-width: 760px)");
}
export function useProjectReturnSearch(
  projectKey: string,
  checkout?: string,
): ProjectWorkspaceSearch {
  const raw = useSyncExternalStore(subscribe, snapshot, () => "{}");
  const singlePane = useSingleProjectPane();
  const search = projectReturnSearch(projectKey, checkout, raw);
  // Only a split layout has room for a remembered worker beside the coordinator.
  if (singlePane && search.thread) return search.checkout ? { checkout: search.checkout } : {};
  return search;
}

// A link to the current project may leave the URL unchanged. A different project's
// retained page has no listeners until its Activity becomes visible again. Keep only
// the latest click in this window until that project can handle it.
const SHOW_CHAT = "studio:show-project-chat";
let pendingChat: string | null = null;

export function requestProjectChat(projectKey: string) {
  pendingChat = projectKey;
  window.dispatchEvent(new Event(SHOW_CHAT));
}

export function useProjectChatRequest(projectKey: string, reveal: () => void) {
  useLayoutEffect(() => {
    const consume = () => {
      if (pendingChat !== projectKey) return;
      pendingChat = null;
      reveal();
    };
    window.addEventListener(SHOW_CHAT, consume);
    consume();
    return () => window.removeEventListener(SHOW_CHAT, consume);
  }, [projectKey, reveal]);
}
/** Called by the active route, never by shell/activity subscriptions or hidden pages. */
export function rememberProjectDestination(
  projectKey: string,
  search: ProjectWorkspaceSearch,
): void {
  if (search.restoreThread) return;
  const values = entries(snapshot());
  const key = keyOf(projectKey);
  const next = parseProjectWorkspaceSearch({ ...search });
  if (JSON.stringify(values[key]) === JSON.stringify(next)) return;
  delete values[key];
  const bounded = Object.fromEntries([...Object.entries(values), [key, next]].slice(-LIMIT));
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(bounded));
    window.dispatchEvent(new Event(CHANGED));
  } catch {
    /* Storage can be unavailable; navigation still works. */
  }
}
export function useRememberProjectDestination(
  projectKey: string | null,
  search: ProjectWorkspaceSearch,
) {
  const { thread, threadEnvironment, checkout, restoreThread } = search;
  useLayoutEffect(() => {
    if (projectKey !== null)
      rememberProjectDestination(projectKey, {
        ...(thread ? { thread } : {}),
        ...(threadEnvironment ? { threadEnvironment } : {}),
        ...(checkout ? { checkout } : {}),
        ...(restoreThread ? { restoreThread } : {}),
      });
  }, [projectKey, thread, threadEnvironment, checkout, restoreThread]);
}
