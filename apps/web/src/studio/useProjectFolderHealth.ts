/**
 * Whether a registered project's folder is still there on its machine. The
 * project page reads it once per project and again after its machine
 * reconnects, at most once per {@link RECHECK_AFTER_MS}, so a folder moved or
 * deleted outside the app is named instead of every thread failing on its own.
 *
 * While the folder is missing its notice checks again every {@link MISSING_RECHECK_MS},
 * so a drive that comes back clears it by itself.
 *
 * The same check says what the folder holds (its layout), which the new-thread
 * workspace default and the workspace guidance read from this one cache.
 *
 * @module useProjectFolderHealth
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { AtomCommandResult } from "@specweave-studio/client-runtime/state/runtime";
import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import type {
  EnvironmentId,
  ProjectFolderCheck,
  ProjectFolderMissing,
  ProjectId,
} from "@specweave-studio/contracts";

import { useEnvironment } from "../state/environments";
import { projectEnvironment } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";

/**
 * unknown: not checked yet, or the check failed. missing: no folder at the
 * project's path. file: a file sits at the project's path.
 *
 * A folder without a repository of its own is not reported: a project may be
 * a subfolder of a repository, or a plain folder on purpose.
 */
export type ProjectFolderHealth = "unknown" | "ok" | "missing" | "file";

/** The health a folder check of the project's own folder reports. */
export function projectFolderHealth(check: ProjectFolderCheck): ProjectFolderHealth {
  if (check.refusal?.reason === "folder_not_directory") return "file";
  if (check.targetExists === false) return "missing";
  return "ok";
}

/**
 * A machine that drops and reconnects again and again checks each folder once
 * in this window. Each check walks the folder on that machine.
 */
export const RECHECK_AFTER_MS = 2 * 60_000;

/** How often a missing folder is looked for again. */
export const MISSING_RECHECK_MS = 30_000;

interface FolderCheckEntry {
  readonly at: number;
  readonly check: Promise<ProjectFolderCheck | null>;
}

/** The latest check per project and folder, shared by every page showing it. */
const checks = new Map<string, FolderCheckEntry>();
/** The last answer per project and folder. A later check that fails leaves it. */
const answers = new Map<string, ProjectFolderCheck>();
const answerListeners = new Set<() => void>();
const subscribeAnswers = (listener: () => void) => {
  answerListeners.add(listener);
  return () => {
    answerListeners.delete(listener);
  };
};

export function resetProjectFolderChecksForTests(): void {
  checks.clear();
  answers.clear();
}

export type RunProjectFolderCheck = (request: {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly healthOnly: true;
  };
}) => Promise<AtomCommandResult<ProjectFolderCheck, unknown>>;

type CheckedProject = Pick<EnvironmentProject, "environmentId" | "id" | "workspaceRoot">;

const checkKey = (project: {
  readonly environmentId: EnvironmentId | null;
  readonly id: ProjectId | null;
  readonly workspaceRoot: string | null;
}) => `${project.environmentId}\n${project.id}\n${project.workspaceRoot ?? ""}`;

function startCheck(
  runCheck: RunProjectFolderCheck,
  project: CheckedProject & { readonly workspaceRoot: string },
): FolderCheckEntry {
  const { environmentId, id: projectId, workspaceRoot } = project;
  const key = checkKey(project);
  const entry: FolderCheckEntry = {
    at: Date.now(),
    check: runCheck({ environmentId, input: { projectId, workspaceRoot, healthOnly: true } }).then(
      (outcome) => (outcome._tag === "Success" ? outcome.value : null),
      () => null,
    ),
  };
  checks.set(key, entry);
  void entry.check.then((settled) => {
    // A newer check answers for the folder now.
    if (checks.get(key) !== entry) return;
    if (settled === null) {
      checks.delete(key);
      return;
    }
    answers.set(key, settled);
    for (const listener of answerListeners) listener();
  });
  return entry;
}

/**
 * The project's own folder check: the cached one when it is younger than
 * {@link RECHECK_AFTER_MS}, otherwise a new one. Null when the check failed;
 * a failed check is tried again on the next read.
 */
export function readProjectFolderCheck(
  runCheck: RunProjectFolderCheck,
  project: CheckedProject,
): Promise<ProjectFolderCheck | null> {
  const { workspaceRoot } = project;
  // A project with no folder has no folder to check.
  if (workspaceRoot === null) return Promise.resolve(null);
  const recent = checks.get(checkKey(project));
  if (recent !== undefined && Date.now() - recent.at < RECHECK_AFTER_MS) return recent.check;
  return startCheck(runCheck, { ...project, workspaceRoot }).check;
}

/** The folder check command, quiet: a failed check is never shown, so it raises no toast either. */
export function useProjectFolderCheckCommand(): RunProjectFolderCheck {
  return useAtomCommand(projectEnvironment.folderCheck, {
    reportFailure: false,
    reportDefect: false,
  }) as RunProjectFolderCheck;
}

/** The project's folder check, read once per project and again after its machine reconnects. */
export function useProjectFolderCheck(project: CheckedProject | null): ProjectFolderCheck | null {
  const runCheck = useProjectFolderCheckCommand();
  const environmentId = project?.environmentId ?? null;
  const connected = useEnvironment(environmentId)?.connection.phase === "connected";
  const projectId = project?.id ?? null;
  const workspaceRoot = project?.workspaceRoot ?? "";
  const key = checkKey({ environmentId, id: projectId, workspaceRoot });
  const [result, setResult] = useState<{
    readonly key: string;
    readonly check: ProjectFolderCheck | null;
  } | null>(null);
  // One check per project and folder, and one more when the machine reconnects
  // once the last check is older than RECHECK_AFTER_MS.
  useEffect(() => {
    if (!connected || environmentId === null || projectId === null) return;
    if (workspaceRoot.trim() === "") return;
    let live = true;
    void readProjectFolderCheck(runCheck, { environmentId, id: projectId, workspaceRoot }).then(
      (check) => {
        if (live) setResult({ key, check });
      },
    );
    return () => {
      live = false;
    };
  }, [connected, environmentId, key, projectId, runCheck, workspaceRoot]);
  // A later check of the same folder, from its notice, reaches every reader.
  useEffect(
    () =>
      subscribeAnswers(() => {
        const check = answers.get(key);
        if (check === undefined) return;
        setResult((current) =>
          current === null || current.key !== key || current.check === check
            ? current
            : { key, check },
        );
      }),
    [key],
  );
  return result?.key === key ? result.check : null;
}

export function useProjectFolderHealth(project: CheckedProject): ProjectFolderHealth {
  const check = useProjectFolderCheck(project);
  return check === null ? "unknown" : projectFolderHealth(check);
}

export interface MissingProjectFolderWatch {
  /** Why the folder is not there. Null from a server that does not say. */
  readonly missing: ProjectFolderMissing | null;
  readonly checking: boolean;
  /** Checks now, whatever the cache holds. Null when the check failed. */
  readonly recheck: () => Promise<ProjectFolderCheck | null>;
}

/**
 * For the notice of a missing folder: why it is missing, a check on demand, and one
 * every {@link MISSING_RECHECK_MS} until the folder is back.
 */
export function useMissingProjectFolderWatch(
  project: CheckedProject,
  isMissing: boolean,
): MissingProjectFolderWatch {
  const runCheck = useProjectFolderCheckCommand();
  const { environmentId, id, workspaceRoot } = project;
  const connected = useEnvironment(environmentId)?.connection.phase === "connected";
  const key = checkKey(project);
  const answer = useSyncExternalStore(
    subscribeAnswers,
    () => answers.get(key) ?? null,
    () => null,
  );
  const [checking, setChecking] = useState(false);
  const check = useCallback(
    () =>
      workspaceRoot === null
        ? Promise.resolve(null)
        : startCheck(runCheck, { environmentId, id, workspaceRoot }).check,
    [environmentId, id, runCheck, workspaceRoot],
  );
  const recheck = useCallback(async () => {
    setChecking(true);
    const settled = await check();
    setChecking(false);
    return settled;
  }, [check]);
  useEffect(() => {
    if (!isMissing || !connected) return;
    // A check that takes longer than the interval is not started twice.
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      void check().then(() => {
        running = false;
      });
    }, MISSING_RECHECK_MS);
    return () => clearInterval(timer);
  }, [check, connected, isMissing]);
  return { missing: (isMissing && answer?.missing) || null, checking, recheck };
}
