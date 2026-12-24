import { describe, expect, it } from "vite-plus/test";

import { ringGroups } from "./usageRingGroups";

const antigravity = [
  {
    id: "Claude%20and%20GPT%20models/Five%20Hour%20Limit%20Remaining",
    kind: "session",
    windowDurationMins: 300,
    modelScope: "Claude and GPT models",
    label: "Claude and GPT models: Five Hour",
  },
  {
    id: "Gemini%20Models/Five%20Hour%20Limit%20Remaining",
    kind: "session",
    windowDurationMins: 300,
    modelScope: "Gemini Models",
    label: "Gemini Models: Five Hour",
  },
  {
    id: "Claude%20and%20GPT%20models/Weekly%20Limit%20Remaining",
    kind: "weekly",
    windowDurationMins: 10_080,
    modelScope: "Claude and GPT models",
    label: "Claude and GPT models: Weekly",
  },
  {
    id: "Gemini%20Models/Weekly%20Limit%20Remaining",
    kind: "weekly",
    windowDurationMins: 10_080,
    modelScope: "Gemini Models",
    label: "Gemini Models: Weekly",
  },
] as const;

const shape = (windows: Parameters<typeof ringGroups>[0]) =>
  ringGroups(windows).map((group) => [group.scope, group.rings.map((ring) => ring.label)]);

describe("ringGroups", () => {
  it("draws a model group's two windows under its name, each named by its window", () => {
    expect(shape(antigravity)).toEqual([
      ["Claude and GPT models", ["5-hour", "Weekly"]],
      ["Gemini Models", ["5-hour", "Weekly"]],
    ]);
  });

  it("still names the one bucket a group reports", () => {
    // A bucket that reports no percentage is not a window: three of four remain.
    expect(shape(antigravity.slice(0, 3))).toEqual([
      ["Claude and GPT models", ["5-hour", "Weekly"]],
      ["Gemini Models", ["5-hour"]],
    ]);
  });

  it("leaves account-wide windows and a single model weekly as they were", () => {
    expect(
      shape([
        { id: "five_hour", kind: "session", label: "Session", windowDurationMins: 300 },
        { id: "seven_day", kind: "weekly", label: "Weekly", windowDurationMins: 10_080 },
        { id: "seven_day_fable", kind: "weekly", label: "Weekly · Fable", modelScope: "Fable" },
      ]),
    ).toEqual([[null, ["Session", "Weekly", "Fable"]]]);
  });

  it("does not give a second ring a name a third already carries", () => {
    const labels = ringGroups(
      ["Weekly", "Weekly", "Weekly 2"].map((label, index) => ({
        id: String(index),
        kind: "weekly" as const,
        label,
      })),
    ).flatMap((group) => group.rings.map((ring) => ring.label));
    expect(labels).toEqual(["Weekly", "Weekly 3", "Weekly 2"]);
  });

  it("never repeats a label inside a group", () => {
    const labels = ringGroups([
      { id: "a", kind: "other", label: "Bucket", modelScope: "Model" },
      { id: "b", kind: "other", label: "Bucket", modelScope: "Model" },
    ]).flatMap((group) => group.rings.map((ring) => ring.label));
    expect(new Set(labels).size).toBe(labels.length);
  });
});
