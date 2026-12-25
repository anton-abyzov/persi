import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@specweave-studio/client-runtime/state/runtime";
import type { ProjectFolderMissing } from "@specweave-studio/contracts";
import { useState } from "react";

import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  useMissingProjectFolderWatch,
  useProjectFolderHealth,
} from "../../studio/useProjectFolderHealth";
import { Button } from "../ui/button";

type NoticeProject = Pick<EnvironmentProject, "environmentId" | "id" | "workspaceRoot">;

/** Why the folder is not there, naming its link target or drive. Null when its path says it all. */
function missingReason(missing: ProjectFolderMissing, workspaceRoot: string | null): string | null {
  const { firstMissing, linkTarget, reason, volume } = missing;
  if (reason === "dangling_link") {
    const why =
      volume !== undefined
        ? `the drive "${volume}" is not connected`
        : firstMissing !== undefined && firstMissing !== linkTarget
          ? `${firstMissing} is not there`
          : "that folder is not there";
    return `It is a link to ${linkTarget ?? "another folder"}, and ${why}.`;
  }
  if (reason === "not_a_folder") return null;
  if (volume !== undefined) return `It is on the drive "${volume}", which is not connected.`;
  return firstMissing !== undefined && firstMissing !== workspaceRoot
    ? `${firstMissing} is not there.`
    : null;
}

/**
 * Names a project folder that is gone, or replaced by a file, on its machine: why,
 * where threads run meanwhile, and the ways back. Silent while the folder is there or
 * its state is not known.
 */
export function ProjectFolderHealthNotice({
  project,
  machine,
  onRelink,
}: {
  project: NoticeProject;
  machine: string;
  /** Opens Project settings at the Project folder row. */
  onRelink: () => void;
}) {
  const health = useProjectFolderHealth(project);
  const isMissing = health === "missing" || health === "file";
  const { missing, checking, recheck } = useMissingProjectFolderWatch(project, isMissing);
  if (!isMissing) return null;
  const reason = missing === null ? null : missingReason(missing, project.workspaceRoot);
  return (
    <div
      className="project-notice sws-pane-notice"
      role="status"
      data-project-folder-health={health}
    >
      <p className="break-words">
        {health === "missing"
          ? `Project folder ${project.workspaceRoot} is missing on ${machine}.`
          : `Project folder ${project.workspaceRoot} on ${machine} is a file, not a folder.`}
        {reason === null ? null : ` ${reason}`}
        {/* Only a server that runs threads there names the app folder. */}
        {missing?.runFolder === undefined
          ? null
          : ` Threads run in the app folder ${missing.runFolder} until it is back.`}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button variant="outline" size="xs" onClick={onRelink}>
          Relink…
        </Button>
        <Button
          variant="outline"
          size="xs"
          disabled={checking}
          aria-busy={checking}
          onClick={() => void recheck()}
        >
          Try again
        </Button>
        {missing?.cloneUrl === undefined ? null : (
          <CloneAgain project={project} recheck={recheck} />
        )}
      </div>
    </div>
  );
}

/** Clones the project's saved repository back to the folder's own path. */
function CloneAgain({
  project,
  recheck,
}: {
  project: NoticeProject;
  recheck: ReturnType<typeof useMissingProjectFolderWatch>["recheck"];
}) {
  const cloneRepository = useAtomCommand(sourceControlEnvironment.cloneRepository, {
    reportFailure: false,
  });
  const [cloning, setCloning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clone = async () => {
    setCloning(true);
    setError(null);
    // The offer can be half a minute old: a link or a drive may sit there by now, and
    // a clone must never land on either.
    const remoteUrl = (await recheck())?.missing?.cloneUrl;
    if (remoteUrl === undefined || project.workspaceRoot === null) {
      setCloning(false);
      setError("The folder changed, so nothing was cloned. Try again.");
      return;
    }
    const result = await cloneRepository({
      environmentId: project.environmentId,
      input: { remoteUrl, destinationPath: project.workspaceRoot },
    });
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(
        !isAtomCommandInterrupted(result) && cause instanceof Error && cause.message.trim()
          ? cause.message
          : "The clone stopped. Try again.",
      );
    } else await recheck();
    setCloning(false);
  };
  return (
    <>
      <Button
        variant="outline"
        size="xs"
        disabled={cloning}
        aria-busy={cloning}
        onClick={() => void clone()}
      >
        {cloning ? "Cloning…" : "Clone again"}
      </Button>
      {error === null ? null : (
        <span className="text-xs text-destructive-foreground" role="alert">
          {error}
        </span>
      )}
    </>
  );
}
