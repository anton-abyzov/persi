// The screen viewer when it has no picture to show (increment 2074): opening, waiting, code,
// locked, and every kind of end. Each scene is reached through the viewer's own reducer.
//   ?scene=connecting|waiting|code|locked|live|ended|stopped|refused|dropped|nokey|keychanged
//   ?scene=claim-asking|claim-failed|claim-elsewhere, before a view starts
// verify-states.mjs asserts where the notice sits, which buttons exist and where focus is.
import { SCREEN_SHARE_RECORD } from "@specweave-studio/contracts";
import { useRef, useState } from "react";

import { ScreenViewerView } from "../../src/components/screenShare/ScreenViewer";
import { ScreenViewerClaimView } from "../../src/components/screenShare/ScreenViewerNotice";
import {
  initialScreenViewer,
  reduceScreenViewer,
  type ScreenViewerEvent,
  type ScreenViewerModel,
} from "../../src/components/screenShare/screenViewer.logic";

const NOW = 1_000_000;
const encoder = new TextEncoder();
const state = (value: unknown): ScreenViewerEvent => ({
  t: "record",
  type: SCREEN_SHARE_RECORD.state,
  data: encoder.encode(JSON.stringify(value)),
  now: NOW,
});
const HANDSHAKE: ScreenViewerEvent = {
  t: "handshake",
  code: "482913",
  machineKey: "machine-key-1",
  pinned: true,
};
const LIVE = state({
  phase: "live",
  displays: [{ id: "1", label: "Built-in display", primary: true }],
  displayId: "1",
  endsAt: NOW + 7_200_000,
  features: ["viewport", "control", "control_status"],
});

const SCENES: Readonly<Record<string, ReadonlyArray<ScreenViewerEvent>>> = {
  connecting: [],
  waiting: [HANDSHAKE, state({ phase: "waiting_for_approval" })],
  code: [{ ...HANDSHAKE, pinned: false }, state({ phase: "needs_code", triesLeft: 3 })],
  locked: [HANDSHAKE, LIVE, state({ phase: "locked" })],
  live: [HANDSHAKE, LIVE],
  ended: [HANDSHAKE, LIVE, { t: "end_here" }],
  stopped: [HANDSHAKE, LIVE, state({ phase: "ended", reason: "stopped_at_machine" })],
  refused: [HANDSHAKE, state({ phase: "ended", reason: "denied" })],
  dropped: [HANDSHAKE, LIVE, { t: "closed", code: 1006, reason: "", opened: true }],
  nokey: [{ t: "no_device_key" }],
  keychanged: [{ t: "handshake_failed", failure: "machine_key_changed" }],
};

const play = (events: ReadonlyArray<ScreenViewerEvent>): ScreenViewerModel =>
  events.reduce<ScreenViewerModel>(
    (model, event) => reduceScreenViewer(model, event).model,
    initialScreenViewer(NOW),
  );

const calls = { closed: 0, retried: 0 };
(window as unknown as { calls: typeof calls }).calls = calls;

export function StatesPage({ scene }: { scene: string }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const areaRef = useRef<HTMLDivElement | null>(null);
  const [model, setModel] = useState(() => play(SCENES[scene] ?? []));
  const nothing = () => {};
  if (scene.startsWith("claim-"))
    return (
      <div className="flex h-dvh min-h-0 flex-col bg-background text-foreground">
        <ScreenViewerClaimView
          claim={scene.slice(6) as "asking" | "failed" | "elsewhere"}
          machine="studio-host"
          onRetry={() => void calls.retried++}
          onClose={() => void calls.closed++}
        />
      </div>
    );
  return (
    <div className="flex h-dvh min-h-0 flex-col bg-background text-foreground">
      <ScreenViewerView
        machine="studio-host"
        model={model}
        now={NOW}
        canvasRef={canvasRef}
        areaRef={areaRef}
        onRequestControl={nothing}
        onStopControl={nothing}
        onTypedCode={nothing}
        onChooseDisplay={nothing}
        // As the session does: End really ends the view, so the header changes under the focus.
        onEnd={() => setModel((current) => reduceScreenViewer(current, { t: "end_here" }).model)}
        onClose={() => void calls.closed++}
        onRetry={() => {
          calls.retried++;
          setModel(play(SCENES.live!));
        }}
        onForgetKey={nothing}
      />
    </div>
  );
}
