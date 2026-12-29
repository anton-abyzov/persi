import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import { AuthSettingsWriteScope, type ThreadEnvMode } from "@specweave-studio/contracts";
import {
  projectSettingsOverrideChangesPatch,
  resolveProjectSettings,
} from "@specweave-studio/shared/projectSettings";
import { UsersIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useEnvironmentSettings, useProjectOverrideWriteMode } from "../../hooks/useSettings";
import { useStudioProjectFileState } from "../../hooks/useStudioProjectFileScripts";
import { useTx } from "../../i18n";
import { useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  RECHECK_AFTER_MS,
  readProjectFolderCheck,
  useProjectFolderCheck,
  useProjectFolderCheckCommand,
} from "../../studio/useProjectFolderHealth";
import { Button } from "../ui/button";

/** About 20 minutes of looking again on an open page. */
const MAX_RECHECKS = 10;

/**
 * Shown once on a project whose folder another Persi account on this computer also has as a
 * project, so threads of both would commit in one checkout. Either answer saves the project's
 * own Use worktrees choice, and a project with a choice of its own never shows it: the setting
 * is the record that it was answered, as is a mode set in the checkout's specweave-studio.json.
 * A folder only possibly shared (an account that has not said which folders it uses) shows
 * nothing until a later check, made while the page stays open, says it is shared.
 */
export function SharedFolderNotice({
  project,
}: {
  project: Pick<EnvironmentProject, "environmentId" | "id" | "workspaceRoot"> & {
    readonly defaultThreadEnvMode?: ThreadEnvMode | null | undefined;
  };
}) {
  const tx = useTx();
  const { environmentId, id: projectId, workspaceRoot } = project;
  const pageCheck = useProjectFolderCheck(project);
  const runCheck = useProjectFolderCheckCommand();
  const key = `${environmentId}\n${projectId}\n${workspaceRoot ?? ""}`;
  const [later, setLater] = useState<{ key: string; using: number; unknown: number } | null>(null);
  const others = later?.key === key ? later : pageCheck?.otherAccounts;
  const using = others?.using ?? 0;
  // An account that has not said which folders it uses says so within a minute of starting:
  // look again while the page is open instead of only on the next visit.
  const waiting = using === 0 && (others?.unknown ?? 0) > 0;
  useEffect(() => {
    if (!waiting) return;
    let live = true;
    let rechecks = 0;
    const timer = setInterval(() => {
      // An account that never publishes (stopped, or on an older build) is not waited on
      // for as long as the page stays open.
      rechecks += 1;
      if (rechecks >= MAX_RECHECKS) clearInterval(timer);
      void readProjectFolderCheck(runCheck, { environmentId, id: projectId, workspaceRoot }).then(
        (check) => {
          if (live && check !== null)
            setLater({ key, using: 0, unknown: 0, ...check.otherAccounts });
        },
      );
    }, RECHECK_AFTER_MS + 1_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [environmentId, key, projectId, runCheck, waiting, workspaceRoot]);
  const projectFile = useStudioProjectFileState(environmentId, workspaceRoot);
  const settings = useEnvironmentSettings(environmentId);
  const writeMode = useProjectOverrideWriteMode(environmentId);
  const allowed = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  // The project's own choice, a legacy project field, or the checkout's file all count as one.
  const chosen =
    projectFile.status === "loading" ||
    resolveProjectSettings(settings, projectId, project, projectFile.file).sources
      .defaultThreadEnvMode !== "environment";
  // Without a way to save the answer the notice could never be dismissed.
  if (chosen || using === 0 || !allowed || writeMode === null) return null;
  async function choose(mode: ThreadEnvMode) {
    if (inFlight.current || writeMode === null) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      const result = await save({
        environmentId,
        input: {
          // Only this key: the project's other overrides stay as saved.
          patch: projectSettingsOverrideChangesPatch(
            settings,
            { [projectId]: { set: { defaultThreadEnvMode: mode } } },
            writeMode === "per-key",
          ),
        },
      });
      if (result._tag === "Failure") setError(tx("Could not save your choice. Try again."));
    } catch {
      setError(tx("Could not save your choice. Try again."));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }
  const disabled = pending;
  return (
    <div
      role="note"
      data-testid="shared-folder-notice"
      className="project-notice sws-pane-notice flex flex-wrap items-center justify-between gap-3"
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <UsersIcon className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
        <div className="min-w-0 text-sm">
          <p className="font-medium">
            {tx("Another Persi account on this computer uses this folder")}
          </p>
          <p className="text-muted-foreground">
            {tx(
              "Threads of both accounts work in the same checkout, so their changes and commits can mix. With Use worktrees on, each new thread here gets its own branch and worktree.",
            )}
          </p>
          {error ? (
            <p role="alert" className="text-destructive-foreground">
              {error}
            </p>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={disabled}
          aria-busy={pending}
          onClick={() => void choose("worktree")}
        >
          {tx("Use worktrees for this project")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() => void choose("local")}
        >
          {tx("Keep sharing the folder")}
        </Button>
      </div>
    </div>
  );
}
