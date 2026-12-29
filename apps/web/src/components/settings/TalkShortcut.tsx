import type { LiveAgentPlatform } from "@specweave-studio/shared/liveAgent/protocol";
import { CheckCircle2Icon } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useTx } from "../../i18n";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { holdAppShortcuts } from "./appShortcutHold";
import { macShortcut } from "./HandsArtwork";
import { shortcutParts, type ShortcutPart } from "./HandsKeyboard";
import { platformShortcut, type HandsBridge } from "./liveAgentBridge";

const GLYPHS: Readonly<Record<string, string>> = {
  Control: "⌃",
  Option: "⌥",
  Command: "⌘",
  Shift: "⇧",
};

const CTRL: ShortcutPart = { label: "Ctrl", codes: ["ControlLeft", "ControlRight"] };
const ALT: ShortcutPart = { label: "Alt", codes: ["AltLeft", "AltRight"] };
const WIN: ShortcutPart = { label: "Win", codes: ["MetaLeft", "MetaRight"] };

/** Each key of an accelerator as a PC keyboard names it: Ctrl, Alt, Shift and Win, no Mac glyphs. */
const WINDOWS_KEYS: Readonly<Record<string, ShortcutPart>> = {
  Control: CTRL,
  Ctrl: CTRL,
  CommandOrControl: CTRL,
  CmdOrCtrl: CTRL,
  Alt: ALT,
  Option: ALT,
  AltGr: { label: "AltGr", codes: ["AltRight"] },
  Super: WIN,
  Meta: WIN,
  Command: WIN,
  Cmd: WIN,
  Return: { label: "Enter", codes: ["Enter"] },
  Enter: { label: "Enter", codes: ["Enter"] },
};

/** The keys of a shortcut for this platform; on macOS exactly `shortcutParts`. */
export function talkKeyParts(
  shortcut: string,
  platform: LiveAgentPlatform = "macos",
): readonly ShortcutPart[] {
  if (platform !== "windows") return shortcutParts(shortcut);
  return shortcut
    .split("+")
    .filter(Boolean)
    .flatMap((part) => (WINDOWS_KEYS[part] ? [WINDOWS_KEYS[part]] : shortcutParts(part)));
}

/** One subscription for the whole dialog, including the review and voice check.
 * Only the registered desktop callback can confirm success. In particular, the
 * recorder seeing a keystroke says nothing about whether macOS gave us the chord. */
export function useShortcutTest(
  bridge: HandsBridge,
  shortcut: string | undefined,
  page: string,
  onConflict: (chord: string | null) => void,
) {
  const [tested, setTested] = useState<{ chord: string; page: string } | null>(null);
  const receive = useEffectEvent((chord: string, taken: boolean) => {
    if (chord !== shortcut) return;
    if (taken) {
      setTested(null);
      onConflict(chord);
    } else {
      onConflict(null);
      setTested({ chord, page });
    }
  });
  useLayoutEffect(() => bridge.testShortcut?.(receive), [bridge]);
  // A round trip to an earlier binding or step requires a fresh registered press.
  if (tested && (tested.chord !== shortcut || tested.page !== page)) {
    setTested(null);
    return null;
  }
  return tested;
}

export function ShortcutWorks() {
  const tx = useTx();
  return (
    <span role="status" className="flex flex-col gap-0.5">
      <span className="flex items-center gap-1.5 text-sm font-medium text-success-foreground">
        <CheckCircle2Icon aria-hidden className="size-4" />
        {tx("Shortcut works")}
      </span>
      <span className="text-xs text-muted-foreground">
        {tx("This was a test. Nothing started.")}
      </span>
    </span>
  );
}

/** Only track the displayed keys, never typed text. macOS can deliver the last
 * key to the global shortcut instead of the page. Light it from the receipt
 * until keyup, a modifier release (Command can mask keyup), or focus loss. */
export function TalkKeys({
  shortcut,
  tested,
  unavailable,
  platform = "macos",
}: {
  unavailable: boolean;
  shortcut: string;
  tested: ReturnType<typeof useShortcutTest>;
  /** Windows names the keys Ctrl, Alt, Shift and Win, with no Mac glyphs. */
  platform?: LiveAgentPlatform;
}) {
  const tx = useTx();
  const parts = talkKeyParts(shortcut, platform);
  const onWindows = platform === "windows";
  const spoken = onWindows ? platformShortcut(shortcut, platform) : macShortcut(shortcut);
  const glyph = (label: string) => (onWindows ? undefined : GLYPHS[label]);
  const [held, setHeld] = useState<readonly string[]>([]);
  const [released, setReleased] = useState<typeof tested>(null);
  const release = useEffectEvent(() => setReleased(tested));
  useLayoutEffect(() => {
    const keys = talkKeyParts(shortcut, platform).flatMap((part) => part.codes);
    const down = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || !keys.includes(event.code)) return;
      setHeld((old) => (old.includes(event.code) ? old : [...old, event.code]));
    };
    const up = (event: KeyboardEvent) => {
      if (!keys.includes(event.code)) return;
      release();
      setHeld((old) =>
        old.filter(
          (code) =>
            code !== event.code &&
            (!event.code.startsWith("Meta") || /^(Control|Shift|Alt|Meta)/.test(code)),
        ),
      );
    };
    const reset = () => {
      release();
      setHeld([]);
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", reset);
    // A test in another app delivers a receipt without a local keyup.
    window.addEventListener("focus", reset);
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", reset);
      window.removeEventListener("focus", reset);
      document.removeEventListener("visibilitychange", reset);
    };
  }, [shortcut, platform]);
  const pressed = parts.map((part) => part.codes.some((code) => held.includes(code)));
  if (tested && released !== tested && pressed.slice(0, -1).every(Boolean))
    pressed[parts.length - 1] = true;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-muted/30 px-3.5 py-3">
      <div role="img" aria-label={spoken} className="flex flex-wrap gap-2">
        {parts.map((part, i) => (
          <kbd
            key={part.label + i}
            aria-hidden
            data-held={pressed[i] || undefined}
            className={cn(
              "flex h-13 min-w-13 flex-col items-center justify-center gap-0.5 rounded-md border border-b-2 px-2.5 font-sans shadow-xs",
              pressed[i]
                ? "translate-y-px border-success bg-success/12 text-success-foreground"
                : "bg-background",
            )}
          >
            <span className="text-lg leading-none font-medium">
              {glyph(part.label) ?? part.label}
            </span>
            {glyph(part.label) && <span className="text-2xs">{part.label}</span>}
          </kbd>
        ))}
      </div>
      {tested ? (
        <ShortcutWorks />
      ) : (
        <div className="flex flex-col gap-0.5">
          <span className="text-sm font-medium">{spoken}</span>
          <span className="text-xs text-muted-foreground">
            {unavailable
              ? tx("Shortcut unavailable")
              : tx("Press these keys to test. The mic stays off.")}
          </span>
        </div>
      )}
    </div>
  );
}

const MODIFIER_NAMES: Readonly<Record<string, string>> = {
  ControlLeft: "Control",
  ControlRight: "Control",
  AltLeft: "Alt",
  AltRight: "Alt",
  MetaLeft: "Command",
  MetaRight: "Command",
  ShiftLeft: "Shift",
  ShiftRight: "Shift",
};

/** Turns the next chord pressed into an accelerator. Only physical key positions are read. */
function acceleratorFromKeys(codes: readonly string[], code: string): string | null {
  const key =
    /^Key([A-Z])$/.exec(code)?.[1] ??
    /^Digit(\d)$/.exec(code)?.[1] ??
    /^(?:Space|F(?:[1-9]|1\d|2[0-4]))$/.exec(code)?.[0];
  if (!key) return null;
  const order = ["Command", "Control", "Alt", "Shift"];
  const modifiers = order.filter((name) => codes.some((held) => MODIFIER_NAMES[held] === name));
  if (modifiers.length === 0 || (modifiers.length === 1 && modifiers[0] === "Shift")) return null;
  return [...modifiers, key].join("+");
}

/** Records the next chord pressed. The setup window and Settings share it. */
export function ShortcutRecorder({
  disabled,
  onRecord,
  variant = "outline",
  size = variant === "link" ? "sm" : "default",
  label,
}: {
  disabled: boolean;
  onRecord: (shortcut: string) => void;
  variant?: "outline" | "link";
  size?: "sm" | "default";
  /** The resting button's name for screen readers, where Change alone does not say what. */
  label?: string;
}) {
  const tx = useTx();
  const [recording, setRecording] = useState(false);
  const record = useRef(onRecord);
  useEffect(() => {
    record.current = onRecord;
  }, [onRecord]);
  useEffect(() => {
    if (!recording) return;
    // The app's own shortcuts are let go while recording, so pressing one records it instead
    // of starting that feature. They come back before the new shortcut is saved.
    const release = holdAppShortcuts();
    const held = new Set<string>();
    const onDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      // Escape cancels the recording only; the page or window stays open.
      if (event.code === "Escape") {
        setRecording(false);
        return;
      }
      if (MODIFIER_NAMES[event.code]) {
        held.add(event.code);
        return;
      }
      const shortcut = acceleratorFromKeys([...held], event.code);
      if (!shortcut) return;
      setRecording(false);
      void release().then(() => record.current(shortcut));
    };
    const onUp = (event: KeyboardEvent) => held.delete(event.code);
    const stop = () => setRecording(false);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") stop();
    };
    window.addEventListener("keydown", onDown, true);
    window.addEventListener("keyup", onUp, true);
    window.addEventListener("blur", stop);
    window.addEventListener("pagehide", stop);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("keydown", onDown, true);
      window.removeEventListener("keyup", onUp, true);
      window.removeEventListener("blur", stop);
      window.removeEventListener("pagehide", stop);
      document.removeEventListener("visibilitychange", onVisibility);
      void release();
    };
  }, [recording]);
  return (
    <Button
      variant={recording ? "default" : variant}
      size={size}
      disabled={disabled}
      aria-pressed={recording}
      aria-label={recording ? undefined : label}
      onClick={() => setRecording(!recording)}
    >
      {recording ? tx("Press your shortcut…") : tx("Change")}
    </Button>
  );
}
