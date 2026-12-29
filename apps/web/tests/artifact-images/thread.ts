// The thread the images belong to. Everything else reads the app's own module.
import { environmentId, PATHS, projectId, threadRef, WORKSPACE } from "./files";

export * from "../../src/state/entities";

const THREAD = {
  environmentId,
  projection: {
    thread: { id: threadRef.threadId },
    messages: [
      {
        id: "message-1",
        role: "assistant",
        text: PATHS.map((path) => `- [${path.split("/").at(-1)}](${path})`).join("\n"),
        createdAt: "2026-01-05T10:00:00.000Z",
      },
    ],
    turnItems: [],
  },
};
const SHELL = { environmentId, projectId, title: "Release notes", worktreePath: WORKSPACE };

export const useThreadProjection = (ref: unknown) => (ref === null ? null : THREAD);
export const useThreadShell = (ref: unknown) => (ref === null ? null : SHELL);
export const useProject = () => null;
