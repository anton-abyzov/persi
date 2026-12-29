import { DEFAULT_SERVER_SETTINGS } from "@specweave-studio/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@specweave-studio/contracts/settings";
import { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  scopeKind: "all" as string,
  run: vi.fn(),
  plan: vi.fn((...args: unknown[]) => ({ args })),
  selectScope: vi.fn(),
  targets: [] as unknown[],
  environments: [] as unknown[],
}));

const opus = { instanceId: "claudeAgent", model: "claude-opus-5-5" };
const sol = { instanceId: "codex", model: "gpt-6.2-sol" };
const held = (selection: typeof opus) => ({
  ...DEFAULT_SERVER_SETTINGS,
  defaultModelSelection: selection,
  textGenerationModelSelection: selection,
});
const machine = (id: string, label: string) => ({
  environmentId: id,
  label,
  connection: { phase: "connected" },
  serverConfig: {
    providers: [
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        enabled: true,
        displayName: "Claude",
        models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }],
      },
      {
        instanceId: "codex",
        driver: "codex",
        enabled: true,
        displayName: "Codex",
        models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2-Sol" }],
      },
    ],
  },
});

vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    scope: { kind: state.scopeKind, environmentIds: [] },
    search: {},
    targets: state.targets,
    environments: state.environments,
    environment: state.environments[0] ?? null,
    selectScope: state.selectScope,
  }),
}));
vi.mock("./useNamedEnvironments", () => ({
  useNamedEnvironments: () => ({ environments: state.environments }),
}));
vi.mock("./useScopedSettings", () => ({
  useRunScopedPlan: () => state.run,
  useScopedSettings: () => DEFAULT_UNIFIED_SETTINGS,
}));
vi.mock("./scopedSettings", () => ({ planScopedSettingsPatch: state.plan }));

import { MachineDifferenceNote } from "./MachineDifferenceNote";

const text = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");

describe("MachineDifferenceNote (1709)", () => {
  let renderer: ReactTestRenderer | null = null;
  const render = (
    settingKey: "defaultModelSelection" | "textGenerationModelSelection" = "defaultModelSelection",
  ) => {
    act(() => {
      renderer = create(<MachineDifferenceNote settingKey={settingKey} title="Default model" />);
    });
    return renderer!;
  };
  beforeEach(() => {
    state.scopeKind = "all";
    state.run = vi.fn();
    state.plan.mockClear();
    state.selectScope = vi.fn();
    const m4 = machine("m4", "M4");
    const m5 = machine("m5", "M5");
    const m1 = { ...machine("m1", "M1"), connection: { phase: "disconnected" } };
    state.environments = [m5, m4, m1];
    state.targets = [
      { environmentId: "m5", label: "M5", settings: held(sol) },
      { environmentId: "m4", label: "M4", settings: held(opus) },
    ];
  });
  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = null;
  });

  it("writes the picked value to every machine", () => {
    const root = render().root;
    const buttons = root.findAll(
      (node) => node.type === "button" && text(node) === "Use this on all machines",
    );
    act(() => buttons[1]!.props.onClick());
    expect(state.plan).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "all" }),
      state.environments,
      {
        defaultModelSelection: opus,
      },
    );
    expect(state.run).toHaveBeenCalledTimes(1);
  });

  it("offers a model for every machine only where each machine lists it", () => {
    state.environments = [
      machine("m5", "M5"),
      {
        ...machine("m4", "M4"),
        serverConfig: {
          providers: [
            {
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              enabled: true,
              displayName: "Claude",
              models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }],
            },
          ],
        },
      },
    ];
    const root = render().root;
    const values = root.findAll(
      (node) => node.props["data-machine-difference-value"] !== undefined,
    );
    // M4 has no Codex, so Sol cannot go to every machine; Opus can.
    expect(text(values[0]!)).toContain("Not available on M4");
    expect(values[1]!.findAll((node) => node.type === "button")).toHaveLength(1);
  });

  const withCodex = (change: Record<string, unknown>) => {
    const m4 = machine("m4", "M4");
    const [claude, codex] = m4.serverConfig.providers;
    state.environments = [
      machine("m5", "M5"),
      { ...m4, serverConfig: { providers: [claude, { ...codex, ...change }] } },
    ];
  };
  const solRow = (root: ReactTestInstance) =>
    text(root.findAll((node) => node.props["data-machine-difference-value"] !== undefined)[0]!);

  it("offers no model for a machine where its source is not installed", () => {
    withCodex({ availability: "unavailable" });
    expect(solRow(render().root)).toContain("Not available on M4");
  });

  it("offers no text generation model where its source cannot write text", () => {
    withCodex({ supportsTextGeneration: false });
    expect(solRow(render("textGenerationModelSelection").root)).toContain("Not available on M4");
    act(() => renderer?.unmount());
    // The same source still runs threads.
    expect(solRow(render().root)).toContain("Use this on all machines");
  });

  it("offers a model the person added on that machine", () => {
    withCodex({ models: [] });
    state.targets = [
      { environmentId: "m5", label: "M5", settings: held(sol) },
      {
        environmentId: "m4",
        label: "M4",
        settings: {
          ...held(opus),
          providers: {
            ...DEFAULT_SERVER_SETTINGS.providers,
            codex: { ...DEFAULT_SERVER_SETTINGS.providers.codex, customModels: [sol.model] },
          },
        },
      },
    ];
    expect(solRow(render().root)).toContain("Use this on all machines");
  });
});
