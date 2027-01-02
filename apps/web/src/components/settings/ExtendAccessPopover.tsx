import { useEffect, useRef, useState } from "react";
import type { StudioFleetWorkers } from "@specweave-studio/contracts/studioFleet";
import { useLocale, useTx } from "../../i18n";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import {
  EXTEND_COOLDOWN_MS,
  EXTEND_WAITING_MS,
  endOf,
  extendExplanation,
  extendPhase,
  extendResult,
} from "./extendAccess.logic";
import { unconfirmed } from "./machineAction";

/**
 * Extend on an allowed outgoing line. The press opens what it extends and why before
 * anything is sent, then stays open through the answer: the line itself can read the
 * same before and after, so the result is said where the press was made.
 */
export function ExtendAccessPopover({
  workers,
  here,
  there,
  busy,
  working,
  slow,
  changedAt,
  extendedTo = null,
  error,
  needsCode = false,
  onConfirm,
}: {
  /** The grant as last answered. */
  readonly workers: StudioFleetWorkers;
  readonly here: string;
  readonly there: string;
  /** Another change on this page is under way, so nothing can be sent. */
  readonly busy: boolean;
  /** This line's change is under way, from here or from the access notice. */
  readonly working: boolean;
  /** It passed its deadline with no answer. */
  readonly slow: boolean;
  /** When this window last changed this access, null when it has not. */
  readonly changedAt: number | null;
  /** The end that change answered with. The line can still show the old one. */
  readonly extendedTo?: string | null;
  /** Why the last change from this line did not take. */
  readonly error: string | null;
  /** The change needs a code made on the other machine, and none is pasted. */
  readonly needsCode?: boolean;
  readonly onConfirm: () => void;
}) {
  const tx = useTx();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [sent, setSent] = useState(false);
  const [waited, setWaited] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // The press is counted only once its change is seen under way: a press the page
  // turned down sent nothing and must not read as done.
  const pressed = useRef(false);
  const before = useRef<Pick<StudioFleetWorkers, "expiresAt"> | null>(null);
  // The last change known when this popup began to follow one. A later one is the success:
  // an error can belong to another page or to the access notice, and never reach this line.
  const since = useRef(changedAt);
  useEffect(() => {
    if (!working) {
      setWaited(false);
      return;
    }
    if (pressed.current) setSent(true);
    const timer = setTimeout(() => setWaited(true), EXTEND_WAITING_MS);
    return () => clearTimeout(timer);
  }, [working]);
  // The popup re-reads the clock when the minute after a change is over.
  useEffect(() => {
    if (!open || changedAt === null) return;
    const left = changedAt + EXTEND_COOLDOWN_MS - Date.now();
    if (left <= 0) return;
    // A timer may fire a moment early, which would leave the minute unfinished for good.
    const timer = setTimeout(() => setNow(Date.now()), left + 50);
    return () => clearTimeout(timer);
  }, [open, changedAt]);

  const succeeded = changedAt !== null && changedAt !== since.current;
  const phase = extendPhase({
    sent,
    succeeded,
    working,
    waited,
    slow,
    sinceChange: changedAt === null ? null : now - changedAt,
  });
  const explanation = extendExplanation(
    { here, there, access: workers.access, expiresAt: workers.expiresAt, locale, needsCode },
    tx,
  );
  // The answer's own end: the line is read again after it and can still show the old one.
  const end = succeeded ? (extendedTo ?? workers.expiresAt) : workers.expiresAt;
  // A failure that arrives while the popup is closed has nowhere to show but a toast.
  const told = useRef(error);
  useEffect(() => {
    if (error && error !== told.current && !open)
      toastManager.add({ type: "error", title: there, description: tx(error) });
    told.current = error;
  }, [error, open, there, tx]);
  const recentEnd = extendedTo ?? workers.expiresAt;
  const send = () => {
    pressed.current = true;
    before.current = { expiresAt: workers.expiresAt };
    since.current = changedAt;
    setSent(false);
    onConfirm();
  };
  const result =
    phase === "done"
      ? extendResult(
          { here, there, previous: before.current, next: { expiresAt: end }, locale },
          tx,
        )
      : null;
  const close = (
    <Button size="xs" variant="outline" onClick={() => setOpen(false)}>
      {tx("Done")}
    </Button>
  );
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          // A popup opened on a change already under way follows it to its answer.
          pressed.current = false;
          if (!working) before.current = null;
          since.current = changedAt;
          setSent(working);
          setNow(Date.now());
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant="outline"
            className="shrink-0"
            // The line's own change keeps the button live, so its progress can be reopened.
            disabled={busy && !working}
            aria-label={explanation.title}
            data-direction-action="extend"
          />
        }
      >
        {working ? tx("Saving…") : tx("Extend")}
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" width="md" singleTrigger aria-label={explanation.title}>
        <div className="space-y-2 text-xs" data-extend-phase={phase}>
          <PopoverTitle>{explanation.title}</PopoverTitle>
          {phase === "explain" || phase === "failed" ? (
            <>
              {explanation.lines.map((line) => (
                <p key={line} className="text-muted-foreground first-of-type:text-foreground">
                  {line}
                </p>
              ))}
              {phase === "failed" ? (
                <p role="alert" className="text-destructive-foreground">
                  {error
                    ? tx(error)
                    : tx(
                        "That change did not go through. Refresh Machines and check this line before trying again.",
                      )}
                </p>
              ) : null}
              <div className="flex justify-end pt-1">
                <Button size="xs" disabled={busy} data-extend-action="confirm" onClick={send}>
                  {phase === "failed" ? tx("Try again") : tx("Extend now")}
                </Button>
              </div>
            </>
          ) : phase === "done" && result ? (
            <>
              <p role="status" className="text-success-foreground">
                {result.now}
              </p>
              {result.before ? <p className="text-muted-foreground">{result.before}</p> : null}
              <div className="flex justify-end pt-1">{close}</div>
            </>
          ) : phase === "recent" ? (
            <>
              <p role="status">
                {recentEnd
                  ? tx("This access changed less than a minute ago. It ends {date}.", {
                      date: endOf(recentEnd, locale),
                    })
                  : tx("This access changed less than a minute ago.")}
              </p>
              <p className="text-muted-foreground">
                {tx("Access can change once a minute, so there is nothing more to send now.")}
              </p>
              <div className="flex justify-end pt-1">{close}</div>
            </>
          ) : (
            <>
              <p role="status">{tx("Asking {there} for a new term…", { there })}</p>
              {phase === "waiting" ? (
                <p className="text-muted-foreground">
                  {tx(
                    "Still waiting for {there}. On a slow connection this can take more than a minute. You can close this: the line shows the result.",
                    { there },
                  )}
                </p>
              ) : phase === "unconfirmed" ? (
                <p className="text-warning-foreground">{unconfirmed()}</p>
              ) : null}
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
