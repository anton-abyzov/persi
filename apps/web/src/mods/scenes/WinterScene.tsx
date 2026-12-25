/**
 * The winter scene a mod asks for with `$.ui.scene("winter")`: a Santa hat on
 * the brand, settled snow with lights on the input of a coordinator chat, and,
 * when a person turned them on, snowflakes falling over the page.
 *
 * All of it is decoration. It takes no pointer, focus or layout space, and it
 * moves only through CSS transforms and opacity, which the compositor runs
 * without JavaScript.
 */
import { type CSSProperties, useEffect, useRef, useState } from "react";

import { useModsStore } from "../modsStore";
import { useWinterSeason } from "./season";
import { useSnowflakesSetting } from "./snowflakesSetting";
import {
  decideSnow,
  framesAreSlow,
  type SnowLevel,
  stepDown,
  useSnowConditions,
} from "./snowMotion";
import { useShelteredSnow, useSnowShelter } from "./snowShelter";
import "./winter.css";

/** Whether a running mod asks for the winter scene and it is the season. */
export function useWinterScene(): boolean {
  const asked = useModsStore((state) => Object.values(state.scenes).includes("winter"));
  return useWinterSeason() && asked;
}

const FLAKES: Readonly<Record<SnowLevel, number>> = { full: 72, light: 28, still: 0 };

/** The first look at the frames waits until the app has settled. */
const FIRST_SAMPLE_MS = 6_000;
const SAMPLE_EVERY_MS = 60_000;
const SAMPLE_FRAMES = 60;
/** Slow frames count only when a second look agrees, so one busy moment costs no snow. */
const CONFIRM_MS = 3_000;

/** Spreads flakes evenly without looking like a grid, the same way on every render. */
const spread = (index: number, step: number) => (index * step) % 1;

function flakeStyle(index: number): CSSProperties {
  // Near flakes are larger, faster and clearer than far ones. None is so clear that text
  // under it cannot be read.
  const depth = spread(index, 0.7548776662);
  const fall = 26 - depth * 13;
  return {
    left: `${(spread(index, 0.6180339887) * 104 - 2).toFixed(2)}%`,
    "--flake-size": `${(3 + depth * depth * 9).toFixed(1)}px`,
    "--flake-opacity": (0.25 + depth * 0.35).toFixed(2),
    "--flake-fall": `${fall.toFixed(1)}s`,
    // Negative, so the sky is already full when the scene starts.
    "--flake-delay": `${(-fall * spread(index, 0.5698402909)).toFixed(1)}s`,
    "--flake-sway": `${(12 + spread(index, 0.3819660113) * 36).toFixed(0)}px`,
    "--flake-sway-time": `${(4 + spread(index, 0.2360679775) * 5).toFixed(1)}s`,
  } as CSSProperties;
}

/** The snow this window gets: what the device allows, less each time its frames run slow. */
function useSnowLevel(inFront: boolean): SnowLevel {
  const allowed = decideSnow(useSnowConditions());
  const [slowSteps, setSlowSteps] = useState(0);
  let level = allowed;
  for (let step = 0; step < slowSteps; step++) level = stepDown(level);

  useEffect(() => {
    // A window behind others gets few frames on purpose, which says nothing about its speed.
    if (level === "still" || !inFront) return;
    let frame = 0;
    let timer = 0;
    const sample = (confirming: boolean) => {
      const intervals: number[] = [];
      let last: number | null = null;
      const tick = (now: number) => {
        if (last !== null) intervals.push(now - last);
        last = now;
        if (intervals.length < SAMPLE_FRAMES) {
          frame = window.requestAnimationFrame(tick);
        } else if (!framesAreSlow(intervals)) {
          timer = window.setTimeout(sample, SAMPLE_EVERY_MS, false);
        } else if (confirming) {
          setSlowSteps((steps) => steps + 1);
        } else {
          timer = window.setTimeout(sample, CONFIRM_MS, true);
        }
      };
      frame = window.requestAnimationFrame(tick);
    };
    timer = window.setTimeout(sample, FIRST_SAMPLE_MS, false);
    return () => {
      window.clearTimeout(timer);
      window.cancelAnimationFrame(frame);
    };
  }, [level, inFront]);
  return level;
}

/** Whether the window is in front. Snow in a window nobody looks at only costs power. */
function useWindowInFront(): boolean {
  const [inFront, setInFront] = useState(() => !document.hidden && document.hasFocus());
  useEffect(() => {
    // Focus inside a frame blurs the window while the document keeps focus.
    const update = () => setInFront(!document.hidden && document.hasFocus());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return inFront;
}

function Snowfall() {
  const inFront = useWindowInFront();
  const level = useSnowLevel(inFront);
  // The lights on the input twinkle only while snow falls in a window in front.
  const moving = level !== "still" && inFront;
  useEffect(() => {
    if (!moving) return;
    document.documentElement.setAttribute("data-winter-moving", "");
    return () => document.documentElement.removeAttribute("data-winter-moving");
  }, [moving]);
  return level === "still" ? null : <Flakes level={level} paused={!inFront} />;
}

function Flakes({ level, paused }: { readonly level: SnowLevel; readonly paused: boolean }) {
  const layer = useRef<HTMLDivElement>(null);
  useShelteredSnow(layer);
  return (
    <div
      ref={layer}
      aria-hidden="true"
      data-winter-snow={level}
      data-paused={paused ? "" : undefined}
    >
      {Array.from({ length: FLAKES[level] }, (_, index) => (
        // The largest few are drawn as crystals, the rest as soft dots.
        <i
          key={index}
          style={flakeStyle(index)}
          {...(spread(index, 0.7548776662) > 0.8 ? { "data-crystal": "" } : {})}
        />
      ))}
    </div>
  );
}

export function WinterSnow() {
  const scene = useWinterScene();
  const [snowflakes] = useSnowflakesSetting();
  return scene && snowflakes ? <Snowfall /> : null;
}

/** Sits on the brand mark's gold planet; its parent is the positioned brand lockup. */
export function WinterHat() {
  if (!useWinterScene()) return null;
  return (
    <svg aria-hidden="true" focusable="false" data-winter-hat="" viewBox="0 0 40 34">
      <path data-part="cap" d="M6 25C8 12 15 4 24 4c7 0 11 5 12 12-4-3-7-3-8-1 2 3 3 6 3 10Z" />
      <path data-part="fold" d="M28 15c1-2 4-2 8 1l-1 2c-3-2-5-2-6 0Z" />
      <rect data-part="fur" x="2" y="23" width="33" height="9" rx="4.5" />
      <circle data-part="fur" cx="36" cy="18" r="4.5" />
    </svg>
  );
}

/**
 * Settled snow and lights on the top edge of the input; its parent is that edge's box.
 * Every composer has one, also where it is not shown: it marks what falling flakes stay off.
 */
export function WinterComposerTrim({ className }: { readonly className?: string }) {
  return useWinterScene() ? <ComposerTrim className={className} /> : null;
}

function ComposerTrim({ className }: { readonly className: string | undefined }) {
  const trim = useRef<HTMLDivElement>(null);
  useSnowShelter(trim);
  return (
    <div ref={trim} aria-hidden="true" data-winter-trim="" className={className}>
      <span data-winter-bank="" />
      <span data-winter-lights="a" />
      <span data-winter-lights="b" />
    </div>
  );
}
