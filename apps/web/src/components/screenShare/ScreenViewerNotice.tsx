/**
 * What the screen viewer shows where the picture would be while there is none (2074): a
 * display that is off, and one notice on it that says why and what can be done.
 *
 * Every state without a picture goes through these, so the window keeps one shape from
 * "Opening…" to "You ended the view".
 */
import {
  AppWindowIcon,
  CircleAlertIcon,
  MonitorIcon,
  MonitorOffIcon,
  ShieldAlertIcon,
  UnplugIcon,
  type LucideIcon,
} from "lucide-react";
import { type ReactNode, type Ref, useEffect, useId, useRef } from "react";

import { useTx } from "../../i18n";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { ScreenViewerHeaderState, ScreenViewerTone } from "./screenViewerTone.logic";

/** Each tone has its own mark as well as its own colour, so colour alone never says it. */
const TONES: Readonly<Record<ScreenViewerTone, { icon: LucideIcon | null; wash: string }>> = {
  neutral: { icon: MonitorOffIcon, wash: "bg-muted text-muted-foreground" },
  progress: { icon: null, wash: "bg-info/10 text-info-foreground" },
  caution: { icon: CircleAlertIcon, wash: "bg-warning/12 text-warning-foreground" },
  error: { icon: UnplugIcon, wash: "bg-error/10 text-error-foreground" },
  security: { icon: ShieldAlertIcon, wash: "bg-warning/12 text-warning-foreground" },
};

/** The window's title line: which machine, and one badge for how the view stands. */
export function ScreenViewerTitle({
  machine,
  state,
}: {
  machine: string;
  state: ScreenViewerHeaderState | null;
}) {
  const tx = useTx();
  return (
    <>
      <MonitorIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <h2 className="min-w-0 truncate text-sm font-semibold">
        {tx("Screen of {machine}", { machine })}
      </h2>
      {state === null ? null : (
        <Badge variant={state.variant} size="sm" data-screen-state={state.variant}>
          {tx(state.label)}
        </Badge>
      )}
    </>
  );
}

/** The area a picture would fill, drawn as a display that is off. Static: nothing repaints. */
export function ScreenViewerStage({ children }: { children: ReactNode }) {
  return (
    <div className="relative w-full self-stretch" data-screen-stage="">
      <div className="screen-stage-display" aria-hidden />
      {/* Unequal room above and below puts the notice at the optical centre; a short window scrolls. */}
      <div className="absolute inset-0 flex flex-col items-center overflow-y-auto p-5 sm:p-8 [@media(max-height:30rem)]:p-3">
        <div className="min-h-0 flex-[2]" aria-hidden />
        {children}
        <div className="min-h-0 flex-[3]" aria-hidden />
      </div>
    </div>
  );
}

export function ScreenViewerNotice({
  tone,
  icon,
  title,
  detail,
  actions,
  children,
  ref,
  ...props
}: {
  tone: ScreenViewerTone;
  /** Another mark than the tone's own, as a lock for a locked machine. */
  icon?: LucideIcon;
  title?: ReactNode;
  detail?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  ref?: Ref<HTMLDivElement>;
  [data: `data-${string}`]: string | undefined;
}) {
  const Mark = icon ?? TONES[tone].icon;
  const id = useId();
  const lead = title === undefined ? detail : title;
  return (
    <div
      ref={ref}
      // Only a notice that takes focus when a view ends can hold it (2074). Any other leaves a
      // press on it to the picture area around it, which is where keys for the machine start.
      tabIndex={ref === undefined ? undefined : -1}
      role="status"
      aria-live="polite"
      aria-labelledby={`${id}-lead`}
      aria-describedby={title === undefined || detail === undefined ? undefined : `${id}-detail`}
      // A narrow window keeps the mark beside the first line and gives the rest its full width.
      className="relative grid w-full max-w-md shrink-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-popup outline-none sm:gap-x-3.5 sm:p-5 dark:shadow-popup-dark"
      data-screen-tone={tone}
      {...props}
    >
      <span
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-lg sm:size-9",
          TONES[tone].wash,
        )}
        aria-hidden
      >
        {Mark === null ? <Spinner size="md" /> : <Mark className="size-4.5" />}
      </span>
      {title === undefined ? (
        <p id={`${id}-lead`} className="flex min-h-8 items-center text-sm text-pretty sm:min-h-9">
          {lead}
        </p>
      ) : (
        <h3
          id={`${id}-lead`}
          className="flex min-h-8 items-center text-base leading-6 font-semibold text-balance sm:min-h-9"
        >
          {lead}
        </h3>
      )}
      <div className="col-span-2 min-w-0 sm:col-span-1 sm:col-start-2">
        {title === undefined || detail === undefined ? null : (
          <p
            id={`${id}-detail`}
            className="mt-1.5 text-sm text-pretty text-muted-foreground sm:mt-0.5"
          >
            {detail}
          </p>
        )}
        {children}
        {actions === undefined ? null : <div className="mt-4 flex flex-wrap gap-2">{actions}</div>}
      </div>
    </div>
  );
}

const CLAIM_TONES = {
  asking: "progress",
  failed: "error",
  not_confirmed: "security",
  elsewhere: "neutral",
} as const;

/** Before a view starts: this window asks whether another already shows the machine. */
export function ScreenViewerClaimView({
  claim,
  machine,
  onRetry,
  onClose,
}: {
  claim: "asking" | "failed" | "elsewhere" | "not_confirmed";
  machine: string;
  onRetry: () => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const noticeRef = useRef<HTMLDivElement | null>(null);
  const settled = claim !== "asking";
  // "View again" went away with the view it retried: the keyboard starts at this notice's
  // actions, unless it is somewhere else on the page.
  useEffect(() => {
    if (!settled) return;
    const active = document.activeElement;
    const root = rootRef.current;
    if (active === null || root === null || root.contains(active) || active.contains(root))
      noticeRef.current?.focus({ preventScroll: true });
  }, [settled]);
  return (
    <div ref={rootRef} className="flex min-h-0 flex-1 flex-col" data-screen-viewer="opening">
      <header className="flex min-h-12 shrink-0 items-center gap-x-3 border-b border-border px-3 py-1.5 sm:px-4">
        <ScreenViewerTitle
          machine={machine}
          state={
            claim === "asking"
              ? { label: "Connecting", variant: "info" }
              : claim === "failed"
                ? { label: "Not shown", variant: "error" }
                : claim === "not_confirmed"
                  ? { label: "Not shown", variant: "outline" }
                  : { label: "Open elsewhere", variant: "outline" }
          }
        />
      </header>
      <div className="relative flex min-h-0 flex-1 bg-muted">
        <ScreenViewerStage>
          <ScreenViewerNotice
            {...(settled ? { ref: noticeRef } : {})}
            tone={CLAIM_TONES[claim]}
            {...(claim === "elsewhere" ? { icon: AppWindowIcon } : {})}
            detail={
              claim === "asking"
                ? tx("Opening the screen of {machine}…", { machine })
                : claim === "failed"
                  ? tx("Could not open the screen of {machine}. Try again.", { machine })
                  : claim === "not_confirmed"
                    ? tx(
                        "Confirm with Touch ID or this Mac's password to open the screen of {machine}. Nothing was opened.",
                        { machine },
                      )
                    : tx("The screen of {machine} is already open in another window.", { machine })
            }
            actions={
              claim === "asking" ? undefined : (
                <>
                  {claim !== "elsewhere" ? (
                    <Button onClick={onRetry}>{tx("View again")}</Button>
                  ) : null}
                  <Button variant="outline" onClick={onClose}>
                    {tx("Close")}
                  </Button>
                </>
              )
            }
            data-screen-elsewhere={claim}
          />
        </ScreenViewerStage>
      </div>
    </div>
  );
}
