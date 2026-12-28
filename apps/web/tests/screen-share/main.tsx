// The screen sharing reminder and the asking card's screen line (increment 2081), on synthetic
// data. Query:
//   ?scene=reminder&missing=off|screen_recording|control|none&turnOn=accept|refuse|same&covered=1
//   ?scene=card&state=one-step|two-steps|closed|linux-off|ask-held|ask-queued|ask-shown&answer=<see mocks.tsx>
//   &theme=light|dark
// verify.mjs presses the buttons, asserts the text and the calls, and screenshots the scenes.
import {
  EnvironmentId,
  type ScreenShareAskAnswer,
  type ScreenShareAskMissing,
  type ScreenShareBridge,
  type ScreenSharePendingAsk,
} from "@specweave-studio/contracts";
import { useState } from "react";
import { createRoot } from "react-dom/client";

import { MachineScreenReadiness } from "../../src/components/screenShare/MachineScreenReadiness";
import { ScreenShareReminder } from "../../src/components/screenShare/ScreenShareReminder";
import { calls, MACHINE } from "./mocks";
import "./fixture.css";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

/** What the reminder told the stand-in app. */
const told = {
  reads: 0,
  shown: [] as Array<string>,
  answers: [] as Array<ScreenShareAskAnswer>,
  settings: 0,
};

const askFor = (missing: ScreenShareAskMissing, id: string): ScreenSharePendingAsk => ({
  id,
  label: "Work laptop",
  shortId: "K7Q2",
  at: "2026-12-10T09:01:00.000Z",
  missing,
  ...(missing === "control" ? { controlList: "accessibility" } : {}),
});

function installBridge() {
  const missing = params.get("missing") ?? "off";
  let ask = missing === "none" ? null : askFor(missing as ScreenShareAskMissing, "ask-first-0001");
  let listener: ((ask: ScreenSharePendingAsk | null) => void) | undefined;
  const bridge = {
    pendingAsk: async () => {
      told.reads++;
      return ask;
    },
    onPendingAsk: (next) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
    askShown: async (id) => {
      told.shown.push(id);
    },
    answerAsk: async (answer) => {
      told.answers.push(answer);
      // The system's own dialog takes a moment.
      await new Promise((done) => setTimeout(done, 250));
      if (answer === "turn-on") {
        if (params.get("turnOn") === "refuse") throw new Error("Authentication was cancelled.");
        if (params.get("turnOn") === "same") return ask;
      }
      ask = null;
      return ask;
    },
  } satisfies Partial<ScreenShareBridge>;
  Object.assign(window, { desktopBridge: { screenShare: bridge } });
  return {
    /** The app says the same ask again. */
    repeat: () => listener?.(ask === null ? null : { ...ask }),
    /** Another ask arrives. */
    another: () => {
      ask = askFor("off", "ask-second-0002");
      listener?.(ask);
    },
    /** Nothing is missing any more. */
    settle: () => {
      ask = null;
      listener?.(ask);
    },
  };
}

/** The shell's lane for notices, with AppSidebarLayout's own classes: verify.mjs compares them. */
const LANE =
  "pointer-events-none fixed inset-x-0 top-[calc(var(--workspace-controls-top,0px)+var(--workspace-topbar-height,2.5rem)+0.5rem)] z-40 mx-auto flex w-[min(30rem,calc(100%-2rem))] flex-col gap-2 [&>[data-low-disk-space-banner]]:static [&>[data-low-disk-space-banner]]:w-full";

function Reminder() {
  const [covered, setCovered] = useState(params.get("covered") === "1");
  Object.assign(window, { uncover: () => setCovered(false) });
  return (
    <div className="h-screen">
      <div
        className="flex h-[var(--workspace-topbar-height)] items-center border-border border-b px-4 text-sm"
        data-fixture-topbar=""
      >
        Add a settings page
      </div>
      <div className={LANE} data-fixture-lane="">
        <ScreenShareReminder covered={covered} onOpenSettings={() => told.settings++} />
        <div
          className="fixed rounded-xl border border-border bg-card px-3.5 py-3 text-muted-foreground text-sm"
          data-low-disk-space-banner=""
        >
          Stand-in for the notice below the reminder
        </div>
      </div>
    </div>
  );
}

function Card() {
  return (
    <div className="mx-auto w-full max-w-2xl p-6">
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
        <p className="pl-7 font-medium text-foreground text-sm">{MACHINE}</p>
        <div className="pl-7">
          <MachineScreenReadiness
            environmentId={EnvironmentId.make("machine-other")}
            name={MACHINE}
          />
        </div>
      </div>
      <ul className="mt-4 text-muted-foreground text-xs" data-fixture-toasts="" />
    </div>
  );
}

const reminder = params.get("scene") !== "card";
Object.assign(window, { fixture: { told, calls, app: reminder ? installBridge() : null } });
createRoot(document.getElementById("root")!).render(reminder ? <Reminder /> : <Card />);
