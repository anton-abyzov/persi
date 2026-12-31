/**
 * Board filter strips, summary header, and routine card extracted from
 * BoardPane.tsx so each UI module stays small and focused.
 */
import type { ProjectBoardResult } from "@specweave-studio/contracts";
import type { EnvironmentThreadShell } from "@specweave-studio/client-runtime/state/shell";
import { boardWorkKind } from "@specweave-studio/shared/specweaveIncrement";

import { useTx } from "../../../i18n";
import type { BoardNotDonePart, BoardThreadTotals } from "../../../studio/boardThreadTotals";
import {
  BOARD_KIND_LABELS,
  boardBehindLine,
  type BoardHealthFilterId,
  type BoardKindFilterId,
  type BoardRoutineException,
} from "../../../studio/projectBoardModel";
import { compactAge } from "../../../studio/shellModel";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { BoardKindChip } from "./BoardWorkKind";

/**
 * Top-level kind filter (`All | Engineering | Marketing | Routines`) with counts.
 */
export function BoardKindStrip(props: {
  readonly counts: {
    readonly all: number;
    readonly engineering: number;
    readonly marketing: number;
    readonly routines: number;
  };
  readonly pick: BoardKindFilterId;
  readonly onPick: (next: BoardKindFilterId) => void;
}) {
  const items: ReadonlyArray<{ readonly id: BoardKindFilterId; readonly count: number }> = [
    { id: "all", count: props.counts.all },
    { id: "engineering", count: props.counts.engineering },
    { id: "marketing", count: props.counts.marketing },
    { id: "routines", count: props.counts.routines },
  ];
  return (
    <div className="sws-board-kind" role="group" aria-label="Filter board by kind">
      {items.map((item) => {
        const active = props.pick === item.id;
        return (
          <button
            key={item.id}
            type="button"
            className="sws-board-kind-pill"
            data-kind={item.id}
            aria-pressed={active}
            onClick={() => props.onPick(item.id)}
          >
            <span>{BOARD_KIND_LABELS[item.id]}</span>
            <span className="sws-board-health-count">{item.count}</span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * Compact routine card rendered in `Needs you` (failed/waiting), `Ready to post`
 * (completed prepareOnly draft), or the `Scheduled` drawer. Non-draggable,
 * outside increment totals, with no automatic publish or close actions.
 */
export function BoardRoutineCard(props: {
  readonly routine: BoardRoutineException;
  readonly now: number;
  readonly thread: EnvironmentThreadShell | null;
  readonly onOpenThread: (thread: EnvironmentThreadShell) => void;
}) {
  const { routine, now, thread, onOpenThread } = props;
  const stamp = routine.lastRunAt ?? routine.updatedAt;
  const body = (
    <>
      <span className="sws-board-card-top">
        <strong className="sws-board-card-title">{routine.title}</strong>
        <span className="sws-board-card-aside">
          {stamp ? (
            <time className="sws-thread-age" dateTime={stamp}>
              {compactAge(stamp, now)}
            </time>
          ) : null}
        </span>
      </span>
      <span className="sws-board-card-tags">
        <span className="sws-board-card-tag">Routine</span>
        <span className="sws-board-card-tag" data-routine-exception={routine.exception}>
          {routine.statusLabel}
        </span>
        <BoardKindChip kind={boardWorkKind({ title: routine.title })} />
      </span>
      <Tooltip>
        <TooltipTrigger render={<span className="sws-board-routine-reason" />}>
          {routine.reason}
        </TooltipTrigger>
        <TooltipPopup side="bottom">{routine.reason}</TooltipPopup>
      </Tooltip>
    </>
  );
  return (
    <article
      className="sws-board-card sws-board-routine-card"
      data-board-routine={routine.id}
      data-exception={routine.exception}
    >
      {thread ? (
        <button
          type="button"
          className="sws-board-routine-head"
          aria-label={`Open routine ${routine.title}, ${routine.statusLabel}`}
          onClick={() => onOpenThread(thread)}
        >
          {body}
        </button>
      ) : (
        <div className="sws-board-routine-head">{body}</div>
      )}
    </article>
  );
}

/**
 * The Board's health strip: clickable filter pills with live counts for
 * Live, Needs you, Waiting threads, Stopped threads, Ready to post, Ready to close, Blocked, Needs fix,
 * Stalled, and Not started open work.
 */
export function BoardHealthStrip(props: {
  readonly options: ReadonlyArray<{
    readonly id: BoardHealthFilterId;
    readonly label: string;
    readonly count: number;
  }>;
  readonly pick: BoardHealthFilterId | null;
  readonly onPick: (next: BoardHealthFilterId | null) => void;
}) {
  const visible = props.options.filter((option) => option.count > 0 || option.id === props.pick);
  if (visible.length === 0) return null;
  return (
    <div className="sws-board-health" role="group" aria-label="Filter increments by health">
      {props.pick !== null ? (
        <button
          type="button"
          className="sws-board-health-pill"
          aria-pressed={false}
          onClick={() => props.onPick(null)}
        >
          All
        </button>
      ) : null}
      {visible.map((option) => {
        const active = props.pick === option.id;
        return (
          <button
            key={option.id}
            type="button"
            className="sws-board-health-pill"
            data-health={option.id}
            aria-pressed={active}
            onClick={() => props.onPick(active ? null : option.id)}
          >
            <span>{option.label}</span>
            <span className="sws-board-health-count">{option.count}</span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * The Board's summary line: how many increments are not done, how many routines
 * are surfaced beside them, and when the project folder lags its default branch.
 */
export function BoardSummary(props: {
  readonly notDone: number;
  /** The groups that add up to `notDone`; empty while a search narrows them. */
  readonly parts: ReadonlyArray<BoardNotDonePart>;
  readonly routines?: number | undefined;
  readonly behind: ProjectBoardResult["behind"];
  readonly now: number;
}) {
  const tx = useTx();
  const behind = boardBehindLine(
    props.behind,
    tx,
    props.behind?.fetchedAt ? compactAge(props.behind.fetchedAt, props.now) : "",
  );
  const routines = props.routines ?? 0;
  return (
    <p className="sws-board-summary" data-board-summary="">
      <span>
        <span className="sws-board-not-done" data-not-done={props.notDone}>
          {tx("{count} not done", { count: props.notDone })}
        </span>
        {props.parts.length > 0 ? (
          <span data-not-done-parts="">
            {/* A count never parts from its label at a line end. */}
            {`: ${props.parts.map((part) => `${part.count}\u00a0${part.label}`).join(" · ")}`}
          </span>
        ) : null}
      </span>
      {routines > 0 ? (
        <span data-routines-count={routines}>
          {" · "}
          {routines} {routines === 1 ? "routine" : "routines"}
        </span>
      ) : null}
      {behind ? (
        <Tooltip>
          <TooltipTrigger render={<span className="sws-board-behind" />}>
            {behind.text}
          </TooltipTrigger>
          <TooltipPopup side="bottom">{behind.title}</TooltipPopup>
        </Tooltip>
      ) : null}
    </p>
  );
}

/**
 * The project's Waiting and Stopped threads, as the Threads pane counts them,
 * and how many of them no open card shows. The filter pills count cards, so this
 * line says "threads" and opens the Threads tab.
 */
export function BoardThreadSummary(props: {
  readonly totals: BoardThreadTotals;
  /** The links were really read and every open card is listed, so the off-card part is true. */
  readonly placed: boolean;
  readonly unreadResolved: number;
  readonly onOpenThreads: () => void;
}) {
  const { waiting, stopped } = props.totals;
  const unread = props.unreadResolved;
  if (waiting.total + stopped.total + unread === 0) return null;
  const none = waiting.noIncrement + stopped.noIncrement;
  const other = waiting.onOtherIncrements + stopped.onOtherIncrements;
  const offCard = props.placed ? none + other : 0;
  const text = [
    `Threads: ${waiting.total} waiting`,
    `${stopped.total} stopped`,
    ...(offCard > 0 ? [`${offCard} of them on no open card`] : []),
    ...(unread > 0 ? [`${unread} resolved ${unread === 1 ? "thread" : "threads"} not read`] : []),
  ].join(" · ");
  const split =
    offCard > 0
      ? [
          ...(none > 0 ? [`${none} with no increment`] : []),
          ...(other > 0 ? [`${other} on a finished or unlisted increment`] : []),
        ].join(", ")
      : null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="sws-board-thread-summary"
            aria-label={`${text}${split ? ` (${split})` : ""}. Open the Threads tab`}
            onClick={props.onOpenThreads}
          />
        }
      >
        {text}
      </TooltipTrigger>
      <TooltipPopup side="bottom">{split ?? "Open the Threads tab"}</TooltipPopup>
    </Tooltip>
  );
}
