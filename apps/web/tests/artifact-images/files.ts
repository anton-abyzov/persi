import { EnvironmentId, ProjectId, ThreadId } from "@specweave-studio/contracts";

/** The images the thread names, outside its workspace. */
export const FOLDER = "/tmp/example/captures";
export const WORKSPACE = "/tmp/example/project";
export const NAMES = ["one", "two", "three", "four", "five", "six"].map(
  (name) => `capture-${name}.png`,
);
export const PATHS = NAMES.map((name) => `${FOLDER}/${name}`);

export const environmentId = EnvironmentId.make("studio-host");
export const projectId = ProjectId.make("example-project");
export const threadRef = { environmentId, threadId: ThreadId.make("example-thread") };
