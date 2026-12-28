/**
 * "Type a request to Persi Jarvis" (Jarvis 2): the File menu opens this small panel over the app.
 *
 * The text goes through `runTurn`, the same desktop handler the Settings card uses, so it meets
 * the same turn engine, safety classification, consent and Stop gates. Approval stays a physical
 * click on the floating HUD: this panel can only cancel a pending action, never approve one.
 */
import type { DesktopJarvis2Bridge, DesktopJarvis2Event } from "@specweave-studio/contracts";
import { useEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { jarvis2ErrorText, jarvis2TurnViewOf } from "./jarvis2Messages";

export const JARVIS2_TYPE_REQUEST_ACTION = "jarvis2-type-request";

export type Jarvis2TypedRequestOutcome =
  | { readonly kind: "empty" }
  | { readonly kind: "reply"; readonly text: string }
  /** The turn ran but was refused, denied or stopped: the typed text stays for another try. */
  | { readonly kind: "refused"; readonly text: string }
  | { readonly kind: "error"; readonly text: string };

/**
 * Sends one typed request through `runTurn`, the very handler a spoken transcript uses, so the
 * turn engine and every safety gate see it the same way.
 */
export async function runJarvis2TypedRequest(
  bridge: Pick<DesktopJarvis2Bridge, "runTurn">,
  text: string,
): Promise<Jarvis2TypedRequestOutcome> {
  const request = text.trim();
  if (!request) return { kind: "empty" };
  try {
    const res = await bridge.runTurn(request);
    if (res.ok) return jarvis2TurnViewOf(res.value);
    return { kind: "error", text: jarvis2ErrorText(res.error, res.refusedReason) };
  } catch {
    return { kind: "error", text: "Persi Jarvis could not run this request." };
  }
}

/** Cancels (never approves) a pending action; false when the desktop could not cancel it. */
export async function cancelJarvis2PendingAction(
  bridge: Pick<DesktopJarvis2Bridge, "approveAction">,
  approvalId: string,
): Promise<boolean> {
  try {
    return (await bridge.approveAction(approvalId, false)).ok;
  } catch {
    return false;
  }
}

export function Jarvis2TypedRequestDialog({
  bridge,
  onClose,
}: {
  readonly bridge: DesktopJarvis2Bridge;
  readonly onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [reply, setReply] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [approval, setApproval] = useState<DesktopJarvis2Event["approval"] | null>(null);

  useEffect(
    () =>
      bridge.onEvent((event) => {
        if (event.kind === "approval_needed" && event.approval) setApproval(event.approval);
        else if (event.kind === "takeover" || event.kind === "turn_result") setApproval(null);
      }),
    [bridge],
  );

  const submit = async () => {
    const request = text.trim();
    if (!request || running) return;
    runningRef.current = true;
    setRunning(true);
    setError(null);
    setReply(null);
    setRefusal(null);
    try {
      const outcome = await runJarvis2TypedRequest(bridge, request);
      if (outcome.kind === "reply") {
        setText("");
        setReply(outcome.text);
      } else if (outcome.kind === "refused") {
        setRefusal(outcome.text);
      } else if (outcome.kind === "error") {
        setError(outcome.text);
      }
    } finally {
      runningRef.current = false;
      setRunning(false);
      setApproval(null);
    }
  };

  const cancelAction = async (shown: NonNullable<typeof approval>) => {
    const ok = await cancelJarvis2PendingAction(bridge, shown.id);
    if (!ok) setError("Could not cancel the action. Click Stop to halt Persi Jarvis.");
  };

  const stop = async () => {
    try {
      await bridge.stop();
    } catch {
      // Stop is best-effort and always clickable.
    }
  };

  // Closing the panel never leaves a turn running headless: Escape, a click outside or the close
  // button stops the active turn first, the same Stop the footer button sends.
  const close = () => {
    if (runningRef.current) {
      runningRef.current = false;
      void stop();
    }
    onClose();
  };

  // The panel can also go away without a close (the menu reopens it, the window reloads).
  useEffect(
    () => () => {
      if (!runningRef.current) return;
      runningRef.current = false;
      void bridge.stop().catch(() => {});
    },
    [bridge],
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="sm:max-w-lg" data-jarvis2-typed-request="">
        <DialogHeader>
          <DialogTitle>Type a request to Persi Jarvis</DialogTitle>
          <DialogDescription>
            Persi Jarvis runs it on the app in front, with the same safety checks as voice. Moving the
            mouse or clicking Stop halts it.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <Input
              aria-label="Request for Persi Jarvis"
              placeholder="Open Calculator"
              autoFocus
              readOnly={running}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                // Enter that confirms an input-method composition is not a submit.
                if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit();
              }}
            />
            {approval ? (
              <div role="alert" className="text-xs text-muted-foreground">
                <div className="font-medium text-foreground">
                  Physical click required: {approval.summary}
                </div>
                <div>
                  {approval.reason} Approve it on the floating Persi Jarvis panel at the top of the
                  screen; it cannot be approved here or by voice.
                </div>
                <Button
                  className="mt-2"
                  size="sm"
                  variant="outline"
                  onClick={() => void cancelAction(approval)}
                >
                  Cancel Action
                </Button>
              </div>
            ) : null}
            {reply ? <p className="text-sm text-foreground">{reply}</p> : null}
            {refusal ? (
              <p
                role="status"
                data-jarvis2-refusal=""
                className="rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm text-foreground"
              >
                {refusal}
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          {running ? (
            <Button type="button" variant="destructive" onClick={() => void stop()}>
              Stop
            </Button>
          ) : (
            <Button type="button" variant="outline" onClick={() => close()}>
              Close
            </Button>
          )}
          <Button
            type="button"
            disabled={running || text.trim().length === 0}
            onClick={() => void submit()}
          >
            {running ? "Working…" : "Run"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Opens the panel when the desktop menu asks for it. */
export function Jarvis2TypedRequestHost({
  open,
  onClose,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const bridge = typeof window !== "undefined" ? window.desktopBridge?.jarvis2 : undefined;
  if (!open || !bridge) return null;
  return <Jarvis2TypedRequestDialog bridge={bridge} onClose={onClose} />;
}
