import type { EnvironmentThreadShell } from "@specweave-studio/client-runtime/state/shell";
import type {
  DependencyNodeStatus,
  ThreadDependencyNode,
} from "@specweave-studio/client-runtime/state/thread-status-engine";
import type { DesignSummary, EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import type { AttentionReason, ProjectAction } from "@specweave-studio/shared/projectAttention";
import { resolveThreadCurrentPullRequestLink } from "@specweave-studio/shared/threadPullRequests";
import {
  CheckIcon,
  GaugeIcon,
  LaptopIcon,
  PaletteIcon,
  RotateCcwIcon,
  WifiOffIcon,
} from "lucide-react";
import { memo, useMemo } from "react";

import { useLatestRef } from "../../../hooks/useLatestRef";
import type { ProviderLabel } from "../../../providerInstances";
import { loadPressedThread } from "../../../state/pressedThread";
import { sameJson } from "../../../state/queryAnswer";
import { paneWords } from "../../../studio/assistantTerms";
import { sessionStateSince } from "../../../studio/overviewModel";
import type { ResolveNotice } from "../../../studio/projectThreadResolution";
import {
  threadToneShowsDot,
  type ThreadPaneGroup,
  type ThreadTone,
} from "../../../studio/shellModel";
import type { ThreadLocation } from "../../../studio/threadLocation";
import type { ThreadPlanCompact } from "../../../studio/threadPlanProgress";
import { threadResolveAction } from "../../../studio/threadResolveAccess";
import { HandoffRowAction, HandoffRowBadge } from "../../handoff/HandoffBadge";
import { PULL_REQUEST_STATE_PRESENTATION } from "../../pullRequest/pullRequestIcons";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { PlanProgressChip } from "../PlanProgressChip";
import { ThreadModelBadge } from "./ModelBadge";
import { ThreadRowRequests } from "./ThreadRowRequests";
import { ThreadUnpinButton, threadRowMenuHandlers } from "./threadRowMenu";
import { Tip } from "./Tip";
import { UnplannedThreadChip } from "./UnplannedThreads";

/** The one pull request a row has room for: the open one, else the latest. */
export function threadPullRequest(thread: EnvironmentThreadShell) {
  const link = resolveThreadCurrentPullRequestLink(thread.pullRequests);
  if (!link) return null;
  const state =
    link.snapshot?.state === "open" && link.snapshot.isDraft
      ? "draft"
      : (link.snapshot?.state ?? "open");
  return { number: link.number, state, ...PULL_REQUEST_STATE_PRESENTATION[state] };
}

function depNodeDotTone(status: DependencyNodeStatus): string {
  switch (status) {
    case "working":
      return "working";
    case "waiting":
      return "background";
    case "needs_you":
      return "waiting";
    case "failed":
    case "stalled":
      return "failed";
    case "completed":
      return "resolved";
    case "unknown":
      return "unknown";
    case "stopped":
    case "paused":
    case "planned":
      return "idle";
  }
}

/** What a row can do. */
export interface ThreadRowActions {
  readonly open: (id: ThreadId, environmentId: EnvironmentId) => void;
  /** Opens a subagent's request where it is answered. */
  readonly openRequest: (
    id: ThreadId,
    environmentId: EnvironmentId,
    reason: AttentionReason,
  ) => void;
  readonly openDesign: (design: DesignSummary) => void;
  /** False when no menu opened, so the right-click keeps its default. */
  readonly openMenu: (
    thread: EnvironmentThreadShell,
    position: { x: number; y: number },
  ) => boolean;
  /** Resolves or reopens the thread, or says why it cannot. */
  readonly toggleResolved: (thread: EnvironmentThreadShell, blocked: string | null) => void;
  readonly unpin: (thread: EnvironmentThreadShell) => void;
}

/** The same functions in every render, each doing what the latest one gave: they redraw no row. */
export function useThreadRowActions(current: ThreadRowActions): ThreadRowActions {
  const latest = useLatestRef(current);
  return useMemo(
    () => ({
      open: (...args) => latest.current.open(...args),
      openRequest: (...args) => latest.current.openRequest(...args),
      openDesign: (...args) => latest.current.openDesign(...args),
      openMenu: (...args) => latest.current.openMenu(...args),
      toggleResolved: (...args) => latest.current.toggleResolved(...args),
      unpin: (...args) => latest.current.unpin(...args),
    }),
    [latest],
  );
}

interface ThreadsPaneRowProps {
  readonly thread: EnvironmentThreadShell;
  readonly group: ThreadPaneGroup["group"];
  /** The machine this window serves. */
  readonly homeEnvironmentId: EnvironmentId;
  /** The personal assistant says topics. */
  readonly personal: boolean | undefined;
  readonly tone: ThreadTone;
  /** The state in words, when they say more than the group's heading. */
  readonly status: string | null;
  /** What the state's word leaves out, shown on hover. */
  readonly statusTip: string | null;
  /** The state and the model, as a screen reader says them. */
  readonly spoken: string;
  readonly readyToResolve: { readonly label: string; readonly detail: string | null } | null;
  readonly entries: ReadonlyMap<string, ProviderLabel>;
  readonly plan: ThreadPlanCompact | null;
  /** It changed code without an increment, and the list says so. */
  readonly unplanned: boolean;
  /** Where the thread runs; null where the list need not say. */
  readonly machine: ThreadLocation | null;
  readonly machineColor: string | undefined;
  readonly hostOffline: boolean;
  /** How long ago the thread changed: "5m". */
  readonly age: string;
  readonly design: DesignSummary | undefined;
  readonly canChange: boolean;
  /** Whether its pin can be taken off from here; null for a row without that button. */
  readonly canUnpin: boolean | null;
  readonly hasMenu: boolean;
  /** What a click opens: the thread, or the subagent that asks. */
  readonly opens: ThreadId;
  /** Why it cannot be resolved or reopened from here. */
  readonly resolveBlocked: string | null;
  readonly resolveDisabled: boolean;
  readonly notice: ResolveNotice | undefined;
  /** What an unfinished thread waits on or runs. */
  readonly dependencies: {
    readonly nodes: readonly ThreadDependencyNode[];
    readonly chain: boolean;
    readonly overflow: number;
  } | null;
  readonly requests: readonly ProjectAction[];
  readonly actions: ThreadRowActions;
}

/**
 * One thread in the Threads pane. The pane works out what each row says, for every update of
 * any thread; a row draws only when that differs from what it shows. So its props are what is
 * on screen: no clock, no list of threads and no function made in a render.
 */
export const ThreadsPaneRow = memo(function ThreadsPaneRow(props: ThreadsPaneRowProps) {
  const { thread, group, tone, status, statusTip, readyToResolve, plan, machine, notice } = props;
  const { design, dependencies, resolveBlocked, actions } = props;
  const say = paneWords(props.personal);
  const pullRequest = threadPullRequest(thread);
  const action = threadResolveAction(thread).action === "reopen" ? "Reopen" : "Resolve";
  const word = (
    <span
      className="sws-thread-status"
      data-tone={tone}
      style={tone === "background" ? { color: "var(--muted-foreground)" } : undefined}
    >
      {tone === "limited" ? <GaugeIcon aria-hidden className="sws-limit-icon" /> : null}
      {status}
    </span>
  );
  return (
    <div>
      <article
        className="sws-thread-row project-thread-card"
        data-tone={tone}
        data-attention={group === "Needs you" ? "" : undefined}
        data-thread-id={thread.id}
        data-thread-environment={thread.environmentId}
        {...threadRowMenuHandlers(
          props.hasMenu ? (position) => actions.openMenu(thread, position) : undefined,
        )}
      >
        <button
          type="button"
          className="sws-thread-open"
          onPointerDown={(event) => loadPressedThread(event, thread.environmentId, props.opens)}
          onClick={() => actions.open(props.opens, thread.environmentId)}
        >
          <span
            className="sws-dot"
            data-tone={threadToneShowsDot(tone) ? tone : "none"}
            aria-hidden
          />
          <span className="sws-thread-text">
            <strong>{thread.title || say("Untitled thread")}</strong>
            <span className="sws-thread-meta">
              <span className="sws-thread-meta-lead">
                {/* A report blocker's whole ask shows on hover; the row shows its first sentence. */}
                {!status ? null : statusTip ? (
                  <Tip label={statusTip} side="top">
                    {word}
                  </Tip>
                ) : (
                  word
                )}
                <ThreadModelBadge thread={thread} entries={props.entries} />
              </span>
              <span className="sws-thread-meta-rest">
                {plan ? <PlanProgressChip plan={plan} /> : null}
                {props.unplanned ? <UnplannedThreadChip canAct={props.canChange} /> : null}
                {readyToResolve ? (
                  <Tip label={readyToResolve.detail ?? readyToResolve.label} side="top">
                    <span className="sws-idle-cue" data-idle-reason="ready_to_resolve">
                      {readyToResolve.label.startsWith("Ready to resolve")
                        ? readyToResolve.label
                        : `Ready to resolve · ${readyToResolve.label}`}
                    </span>
                  </Tip>
                ) : null}
                {pullRequest ? (
                  <span className="sws-thread-pr" data-state={pullRequest.state}>
                    <pullRequest.Icon aria-hidden className={pullRequest.toneClassName} />
                    <span className="sr-only">Pull request </span>#{pullRequest.number}
                    <span className="sr-only">, {pullRequest.label}</span>
                  </span>
                ) : null}
                <HandoffRowBadge
                  environmentId={thread.environmentId}
                  threadId={thread.id}
                  localEnvironmentId={props.homeEnvironmentId}
                  hostOffline={props.hostOffline}
                />
                {thread.runtime?.lastError ? (
                  <span className="sws-thread-error">{thread.runtime.lastError}</span>
                ) : null}
              </span>
            </span>
          </span>
          {machine ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    className="sws-thread-machine machine-mark"
                    data-machine-id={machine.executionMachineId}
                    data-machine-color={props.machineColor}
                    data-execution={machine.state}
                    data-moved={machine.moved || undefined}
                  />
                }
              >
                {machine.state === "unknown" ? (
                  <WifiOffIcon aria-hidden />
                ) : (
                  <LaptopIcon aria-hidden />
                )}
                <span className="sr-only">{machine.description}</span>
                <span className="sws-thread-machine-name" aria-hidden>
                  {machine.moved ? <span className="sws-thread-machine-arrow">→ </span> : null}
                  {machine.label.split(" → ").at(-1)}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="bottom">{machine.description}</TooltipPopup>
            </Tooltip>
          ) : null}
          <span className="sr-only">, {props.spoken}, updated</span>
          <time className="sws-thread-age" dateTime={sessionStateSince(thread)}>
            {props.age}
          </time>
        </button>
        {design ? (
          <Tip label={`Open the design ${design.title || "Untitled"}`}>
            <button
              type="button"
              className="sws-thread-design-action"
              data-testid="thread-design-pill"
              onClick={() => actions.openDesign(design)}
            >
              <PaletteIcon aria-hidden />
              Design
            </button>
          </Tip>
        ) : null}
        <HandoffRowAction
          environmentId={thread.environmentId}
          threadId={thread.id}
          localEnvironmentId={props.homeEnvironmentId}
          hostOffline={props.hostOffline}
          canOperate={props.canChange}
          onOpenThread={actions.open}
        />
        {props.canUnpin === null ? null : (
          <ThreadUnpinButton
            label={say("Unpin thread")}
            disabled={!props.canUnpin}
            onUnpin={() => actions.unpin(thread)}
          />
        )}
        <Tip label={resolveBlocked ?? `${action} ${thread.title}`}>
          <button
            type="button"
            className="sws-thread-action"
            disabled={props.resolveDisabled}
            // Blocked says why on hover and on click: a disabled button does neither.
            aria-busy={notice?.pending || undefined}
            aria-disabled={resolveBlocked !== null || notice?.pending || undefined}
            aria-label={action}
            onClick={() => {
              if (!notice?.pending) actions.toggleResolved(thread, resolveBlocked);
            }}
          >
            {action === "Reopen" ? <RotateCcwIcon aria-hidden /> : <CheckIcon aria-hidden />}
            <span>{action}</span>
          </button>
        </Tip>
      </article>
      {notice && (
        <p className="sws-resolve-note" role={notice.pending ? "status" : "alert"}>
          {notice.message}
        </p>
      )}
      {dependencies !== null && dependencies.nodes.length > 0 ? (
        <div
          className="sws-thread-deps"
          role="group"
          data-thread-deps={thread.id}
          aria-label={say("Active dependencies")}
        >
          <span className="sws-thread-deps-label">
            {group === "Waiting" ? "Waiting on" : "Running"}
          </span>
          <span className="sws-thread-deps-chain">
            {dependencies.nodes.map((node, index) => (
              <span key={node.key} className="sws-thread-deps-item">
                {index > 0 && dependencies.chain ? (
                  <span className="sws-thread-deps-arrow" aria-hidden>
                    →
                  </span>
                ) : null}
                <DependencyChip node={node} onOpen={actions.open} />
              </span>
            ))}
            {dependencies.overflow > 0 ? (
              <span className="sws-thread-deps-more">+{dependencies.overflow} more</span>
            ) : null}
          </span>
        </div>
      ) : null}
      <ThreadRowRequests requests={props.requests} onOpen={actions.openRequest} />
    </div>
  );
}, sameJson);

/** One thread, subagent or task a row waits on or runs; a thread opens on a click. */
function DependencyChip(props: { node: ThreadDependencyNode; onOpen: ThreadRowActions["open"] }) {
  const { node, onOpen } = props;
  const { threadId, environmentId } = node;
  const inactivePeerDetail =
    (node.kind === "thread_wait" || node.kind === "subagent") &&
    node.status !== "working" &&
    node.status !== "waiting" &&
    node.status !== "needs_you"
      ? node.detail
      : null;
  const face = (
    <>
      <span className="sws-dot" data-tone={depNodeDotTone(node.status)} aria-hidden />
      <span>{inactivePeerDetail ? `${node.label} · ${inactivePeerDetail}` : node.label}</span>
    </>
  );
  return (
    <Tip label={node.detail ?? node.label}>
      {threadId !== null && environmentId !== null ? (
        <button
          type="button"
          className="sws-dep-chip"
          data-dep-kind={node.kind}
          data-dep-status={node.status}
          onClick={() => onOpen(threadId, environmentId)}
        >
          {face}
        </button>
      ) : (
        <span className="sws-dep-chip" data-dep-kind={node.kind} data-dep-status={node.status}>
          {face}
        </span>
      )}
    </Tip>
  );
}
