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
import type { ReactNode, Ref } from "react";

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
    <div className="screen-stage relative w-full self-stretch" data-screen-stage="">
      <div className="screen-stage-display" aria-hidden />
      {/* Unequal room above and below puts the notice at the optical centre; a short window scrolls. */}
      <div className="absolute inset-0 flex flex-col items-center overflow-y-auto p-5 sm:p-8">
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
  return (
    <div
      ref={ref}
      // Only a notice that takes focus when a view ends can hold it (2074). Any other leaves a
      // press on it to the picture area around it, which is where keys for the machine start.
      tabIndex={ref === undefined ? undefined : -1}
      role="status"
      aria-live="polite"
      className="relative flex w-full max-w-md shrink-0 flex-col gap-2.5 rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-popup outline-none sm:flex-row sm:gap-3.5 sm:p-5 dark:shadow-popup-dark"
      data-screen-tone={tone}
      {...props}
    >
      <span
        className={cn(
          "flex size-9 shrink-0 items-center justify-center rounded-lg",
          TONES[tone].wash,
        )}
        aria-hidden
      >
        {Mark === null ? <Spinner size="md" /> : <Mark className="size-4.5" />}
      </span>
      <div className="min-w-0 flex-1">
        {title === undefined ? null : (
          <h3 className="text-base leading-6 font-semibold text-balance sm:pt-1.5">{title}</h3>
        )}
        {detail === undefined ? null : (
          <p
            className={cn(
              "text-sm text-pretty",
              title === undefined
                ? "flex items-center text-foreground sm:min-h-9"
                : "mt-1 text-muted-foreground",
            )}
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

/** Before a view starts: this window asks whether another already shows the machine. */
export function ScreenViewerClaimView({
  claim,
  machine,
  onRetry,
  onClose,
}: {
  claim: "asking" | "failed" | "elsewhere";
  machine: string;
  onRetry: () => void;
  onClose: () => void;
}) {
  const tx = useTx();
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-screen-viewer="opening">
      <header className="flex min-h-12 shrink-0 items-center gap-x-3 border-b border-border px-3 py-1.5 sm:px-4">
        <ScreenViewerTitle
          machine={machine}
          state={
            claim === "asking"
              ? { label: "Connecting", variant: "info" }
              : claim === "failed"
                ? { label: "Not shown", variant: "error" }
                : null
          }
        />
      </header>
      <div className="relative flex min-h-0 flex-1">
        <ScreenViewerStage>
          <ScreenViewerNotice
            tone={claim === "asking" ? "progress" : claim === "failed" ? "error" : "neutral"}
            {...(claim === "elsewhere" ? { icon: AppWindowIcon } : {})}
            detail={
              claim === "asking"
                ? tx("Opening the screen of {machine}…", { machine })
                : claim === "failed"
                  ? tx("Could not open the screen of {machine}. Try again.", { machine })
                  : tx("The screen of {machine} is already open in another window.", { machine })
            }
            actions={
              claim === "asking" ? undefined : (
                <>
                  {claim === "failed" ? (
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
