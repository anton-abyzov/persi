import type { EnvironmentId } from "@specweave-studio/contracts";
import { Link } from "@tanstack/react-router";
import { Button } from "./ui/button";
import { useEffect, useState } from "react";

import { isElectron } from "../env";
import { useEnvironmentShellLive } from "../state/entities";
import { useEnvironments } from "../state/environments";
import { useMachineNicknames } from "../studio/machineNickname";
import { checkoutUnavailableReason } from "../studio/projectCoordinatorMachine";
import {
  THREAD_ROUTE_GRACE_MS,
  THREAD_ROUTE_SLOW_MS,
  threadRouteProblem,
} from "../studio/threadRouteProblem";
import { useUnreachableHosts } from "../studio/unreachableHosts";
import type { ThreadRouteLookupState } from "../studio/useThreadRouteLookup";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

/** A thread's page with no conversation to show: why, and the way back. */
export function ThreadRouteProblem(props: {
  environmentId: EnvironmentId;
  state: "missing" | "loading";
  deleted: boolean;
  /** What the machines answered when asked for the thread; null when none was asked. */
  lookup?: ThreadRouteLookupState | null;
  onRetry?: () => void;
}) {
  const { environments } = useEnvironments();
  const unreachable = useUnreachableHosts();
  const projectsLive = useEnvironmentShellLive(props.environmentId);
  const nickname = useMachineNicknames();
  const [waitedMs, setWaitedMs] = useState(0);
  useEffect(() => {
    const timers = [THREAD_ROUTE_GRACE_MS, THREAD_ROUTE_SLOW_MS].map((ms) =>
      setTimeout(() => setWaitedMs(ms), ms),
    );
    return () => timers.forEach(clearTimeout);
  }, []);
  const machineNames = (ids: ReadonlyArray<EnvironmentId>) =>
    ids.map((id) =>
      nickname(id, environments.find((item) => item.environmentId === id)?.label ?? undefined),
    );
  const lookup = props.lookup ?? null;
  const label = environments.find((item) => item.environmentId === props.environmentId)?.label;
  const name = nickname(props.environmentId, label);
  const problem = threadRouteProblem({
    state: props.state,
    deleted: props.deleted,
    host: checkoutUnavailableReason({
      environmentId: props.environmentId,
      environments,
      unreachable,
      projectsLive,
    }),
    machine: label || name !== props.environmentId ? name : null,
    waitedMs,
    lookup: lookup?.kind === "missing" || lookup?.kind === "unavailable" ? lookup.kind : "pending",
    asked: lookup?.kind === "missing" ? machineNames(lookup.asked) : [],
    unasked:
      lookup?.kind === "missing" || lookup?.kind === "unavailable"
        ? machineNames(lookup.unasked)
        : [],
  });
  const canRetry =
    props.onRetry !== undefined && (problem.kind === "missing" || problem.kind === "unchecked");
  const opening = problem.kind === "opening";
  return (
    <div
      className="project-surface flex min-h-0 flex-1 flex-col"
      data-thread-route-problem={problem.kind}
      aria-busy={opening}
    >
      <WorkspacePageHeader electron={isElectron}>Thread</WorkspacePageHeader>
      <div className="project-empty flex flex-col gap-2" role={opening ? "status" : "alert"}>
        {opening ? <p>{problem.title}</p> : <h1>{problem.title}</h1>}
        {problem.detail === null ? null : (
          <p className="max-w-[68ch] text-muted-foreground">{problem.detail}</p>
        )}
        {opening ? null : (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {canRetry ? <Button onClick={props.onRetry}>Check again</Button> : null}
            <Button variant="outline" render={<Link to="/" />}>
              Back to Overview
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
