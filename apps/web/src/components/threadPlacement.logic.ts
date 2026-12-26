import { isProjectCoordinatorThreadId, type ThreadListing } from "@specweave-studio/contracts";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@specweave-studio/client-runtime/state/models";
import { isPersonalAssistantProject } from "@specweave-studio/shared/personalAssistant";

import { projectThreadShownInChats } from "../studio/projectPaneThreads";

type PlacedThread = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "projectId" | "movedTo" | "lineage" | "source" | "listing"
> &
  Partial<Pick<EnvironmentThreadShell, "createdBy" | "forkedFrom">>;

/** A project thread's two places: whether Chats lists it now. */
export interface ThreadPlacement {
  readonly shownInChats: boolean;
}

/**
 * What the menus offer for a project's thread, or null when it has no other place to go: a chat
 * without a project, a coordinator, a personal topic, or a helper that belongs to another thread.
 * The server checks the same rules again when the thread moves.
 */
export function threadPlacement(
  thread: PlacedThread,
  project: Pick<EnvironmentProject, "id" | "workspaceSettings"> | null | undefined,
  lookup: (id: string) => PlacedThread | undefined,
): ThreadPlacement | null {
  if (!project || thread.movedTo != null || isPersonalAssistantProject(project)) return null;
  const isCoordinator = (id: string) => isProjectCoordinatorThreadId(id, project);
  if (isCoordinator(thread.id) || thread.source?.purpose === "advisor") return null;
  const parent = thread.lineage.parentThreadId;
  if (
    thread.lineage.relationshipToParent === "subagent" &&
    // One the person placed is its own conversation, also after its coordinator is replaced.
    thread.listing == null &&
    (parent === null || !isCoordinator(parent))
  ) {
    return null;
  }
  return { shownInChats: projectThreadShownInChats(thread, project, lookup) };
}

/** The listing that puts the thread in the other place. */
export const otherListing = (placement: ThreadPlacement): ThreadListing =>
  placement.shownInChats ? "project" : "chats";

export const listingActionLabel = (placement: ThreadPlacement): string =>
  placement.shownInChats ? "Show only in the project" : "Show in Chats";
