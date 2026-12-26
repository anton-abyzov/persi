import { isScratchProject } from "@specweave-studio/client-runtime/state/projects";
import type { ScopedThreadRef } from "@specweave-studio/contracts";

import {
  readEnvironmentSupportsMoveToChats,
  readProject,
  readScratchWorkspaceRoot,
  readThreadShell,
} from "../state/entities";
import { type ThreadPlacement, threadPlacement } from "./threadPlacement.logic";

/** {@link threadPlacement} for a thread as it is now, null where its server cannot do it. */
export function readThreadPlacement(ref: ScopedThreadRef): ThreadPlacement | null {
  const { environmentId } = ref;
  if (!readEnvironmentSupportsMoveToChats(environmentId)) return null;
  const thread = readThreadShell(ref);
  if (thread === null) return null;
  const project = readProject({ environmentId, projectId: thread.projectId });
  if (project === null || isScratchProject(project, readScratchWorkspaceRoot(environmentId))) {
    return null;
  }
  return threadPlacement(
    thread,
    project,
    (id) =>
      readThreadShell({ environmentId, threadId: id as ScopedThreadRef["threadId"] }) ?? undefined,
  );
}
