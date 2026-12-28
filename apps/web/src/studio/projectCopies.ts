/**
 * RPC commands for bounded read-only discovery and guarded link-only adoption
 * of existing project copies on a destination machine (1543).
 *
 * Pure cache, durable receipt storage, error classification, and comparison helpers
 * live in `./projectCopiesState` and are re-exported here.
 *
 * @module projectCopies
 */
import {
  createEnvironmentRpcCommand,
  type AtomCommandResult,
} from "@specweave-studio/client-runtime/state/runtime";
import {
  PROJECT_COPIES_RPC_METHODS as M,
  type EnvironmentId,
  type ProjectCopiesAdoptInput,
  type ProjectCopiesAdoptResult,
  type ProjectCopiesDiscoverInput,
  type ProjectCopiesDiscoverResult,
} from "@specweave-studio/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useAtomCommand } from "../state/use-atom-command";

export * from "./projectCopiesState";

export const projectCopies = {
  discover: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "project-copies:discover",
    tag: M.projectCopiesDiscover,
  }),
  adopt: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "project-copies:adopt",
    tag: M.projectCopiesAdopt,
  }),
};

export interface ProjectCopiesCommands {
  readonly discover: (value: {
    readonly environmentId: EnvironmentId;
    readonly input: ProjectCopiesDiscoverInput;
  }) => Promise<AtomCommandResult<ProjectCopiesDiscoverResult, unknown>>;
  readonly adopt: (value: {
    readonly environmentId: EnvironmentId;
    readonly input: ProjectCopiesAdoptInput;
  }) => Promise<AtomCommandResult<ProjectCopiesAdoptResult, unknown>>;
}

export function useProjectCopiesCommands(): ProjectCopiesCommands {
  const discover = useAtomCommand(projectCopies.discover, { reportFailure: false });
  const adopt = useAtomCommand(projectCopies.adopt, { reportFailure: false });
  return { discover, adopt };
}
