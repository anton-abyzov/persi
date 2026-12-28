/**
 * The reminder on the asked Mac (2081): another device of this person wants to view its screen
 * and something is still missing here. The app keeps the ask, so it survives a reload and a
 * restart until it is answered. Nothing here turns sharing on by itself: "Turn on…" asks the
 * system for Touch ID or the password, exactly as the switch in Settings does.
 */
import type { ScreenShareAskAnswer, ScreenSharePendingAsk } from "@specweave-studio/contracts";
import { ScreenShareIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useTx } from "../../i18n";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { screenShareReminderModel } from "./screenShareReminder.logic";

export function ScreenShareReminder({
  covered = false,
  onOpenSettings,
}: {
  /** A sheet lies over the shell: the reminder stays, but nobody has seen it. */
  readonly covered?: boolean;
  /** Opens Settings > Machines > Screen sharing. */
  readonly onOpenSettings: () => void;
}) {
  const tx = useTx();
  const [ask, setAsk] = useState<ScreenSharePendingAsk | null>(null);
  const [answering, setAnswering] = useState(false);
  /** Counts what the app said, so a slow older read never replaces newer news. */
  const news = useRef(0);
  /** The last ask the app was told about. */
  const told = useRef<string | null>(null);

  useEffect(() => {
    const bridge = window.desktopBridge?.screenShare;
    // An app from before 2081, a browser tab or a Linux machine keeps no asks.
    if (bridge?.pendingAsk === undefined || bridge.answerAsk === undefined) return;
    const read = bridge.pendingAsk;
    let gone = false;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      const asOf = ++news.current;
      void read()
        .then((next) => {
          if (!gone && news.current === asOf) setAsk(next);
        })
        // What is on screen stays until the app says otherwise.
        .catch(() => {});
    };
    const unsubscribe = bridge.onPendingAsk?.((next) => {
      news.current++;
      setAsk(next);
    });
    refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      gone = true;
      unsubscribe?.();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  const id = ask?.id;
  useEffect(() => {
    if (id === undefined || covered) return;
    const tell = () => {
      // A hidden window has shown nothing to anybody.
      if (told.current === id || document.visibilityState !== "visible") return;
      told.current = id;
      void window.desktopBridge?.screenShare?.askShown?.(id).catch(() => {});
    };
    tell();
    document.addEventListener("visibilitychange", tell);
    return () => document.removeEventListener("visibilitychange", tell);
  }, [id, covered]);

  if (ask === null) return null;
  const model = screenShareReminderModel(ask);
  const answer = (choice: ScreenShareAskAnswer) => {
    const send = window.desktopBridge?.screenShare?.answerAsk;
    if (send === undefined) return;
    setAnswering(true);
    void send(choice)
      .then((next) => {
        news.current++;
        setAsk(next);
      })
      // Failed or cancelled: nothing changed there, so the reminder stays.
      .catch(() => {})
      .finally(() => setAnswering(false));
  };
  return (
    <Alert
      variant="info"
      surface="glass"
      role="status"
      controlAlignment="first-line"
      className="pointer-events-auto w-full"
      data-screen-share-reminder={ask.missing}
    >
      <ScreenShareIcon />
      <AlertTitle className="break-words">{tx(model.title.text, model.title.params)}</AlertTitle>
      <AlertDescription>
        {tx(model.body.text, model.body.params)}
        <span className="flex flex-wrap gap-2">
          <Button
            size="xs"
            disabled={answering}
            onClick={() => (model.action.kind === "turn-on" ? answer("turn-on") : onOpenSettings())}
            data-screen-share-reminder-action={model.action.kind}
          >
            {tx(model.action.label)}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={answering}
            onClick={() => answer("not-now")}
            data-screen-share-reminder-dismiss=""
          >
            {tx("Not now")}
          </Button>
        </span>
      </AlertDescription>
    </Alert>
  );
}
