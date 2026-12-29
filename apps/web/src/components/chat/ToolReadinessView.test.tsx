import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@specweave-studio/contracts";

import { ToolReadinessPanel } from "./ToolReadinessView";
import { toolReadiness, type ToolReadinessInput } from "./toolReadiness.logic";

const openSystemSettings = vi.fn(async () => undefined);
let localApi: unknown = { shell: { openSystemSettings } };
vi.mock("../../localApi", () => ({ readLocalApi: () => localApi }));
vi.mock("@tanstack/react-router", () => ({
  Link: (props: { to: string; search?: unknown; hash?: string; children?: unknown }) => (
    <a href={props.to} data-search={props.search} data-hash={props.hash}>
      {props.children as never}
    </a>
  ),
}));

const environmentId = EnvironmentId.make("fixture-machine");
const BASE: ToolReadinessInput = {
  online: true,
  os: "darwin",
  runtimeMode: "full-access",
  planMode: false,
  owner: true,
  computer: {
    enabled: true,
    teamRulesLocked: false,
    server: null,
    permissions: { screenRecording: false, accessibility: true },
    local: true,
  },
  chrome: { kind: "not-set-up", profiles: [] },
};

async function render(input: ToolReadinessInput) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let renderer!: ReactTestRenderer;
  await act(() => {
    renderer = create(
      <ToolReadinessPanel
        readiness={toolReadiness(input)}
        machine="Office Mac"
        environmentId={environmentId}
      />,
    );
  });
  return renderer;
}

afterEach(() => {
  vi.unstubAllGlobals();
  openSystemSettings.mockClear();
  localApi = { shell: { openSystemSettings } };
});

it("opens the missing pane on this Mac and links Chrome pairing for that machine", async () => {
  const renderer = await render(BASE);
  const text = JSON.stringify(renderer.toJSON());
  expect(text).toContain("Persi needs Screen Recording on ");
  expect(text).toContain("Office Mac");
  const button = renderer.root.findByProps({ "data-system-settings-pane": "screen-recording" });
  expect(button.type).toBe("button");
  await act(() => button.props.onClick());
  expect(openSystemSettings).toHaveBeenCalledWith("screen-recording");
  const pair = renderer.root.findAll((node) => node.props.href === "/settings/chrome")[0]!;
  expect(pair.props["data-search"]).toEqual({ machine: environmentId });
  expect(text).toContain("paste it into the extension");
  await act(() => renderer.unmount());
});

it("links Agent access settings to the execution machine for both computer and browser access", async () => {
  const renderer = await render({
    ...BASE,
    computer: { ...BASE.computer, enabled: false },
    chrome: { ...BASE.chrome, enabled: false, kind: "paired", profiles: ["Work"] },
  });
  const links = renderer.root.findAll(
    (node) => node.props.href === "/settings/integrations/access",
  );
  expect(links).toHaveLength(2);
  expect(links.map((node) => node.props["data-search"])).toEqual([
    { machine: environmentId },
    { machine: environmentId },
  ]);
  expect(links.map((node) => node.props["data-hash"])).toEqual([
    "agent-computer-access",
    "agent-browser-access",
  ]);
  await act(() => renderer.unmount());
});

it("names the machine and macOS path instead of a link for another Mac", async () => {
  const renderer = await render({
    ...BASE,
    computer: {
      ...BASE.computer,
      local: false,
      permissions: null,
      server: {
        state: "ready",
        platform: "macos",
        permissions: { screenRecording: false, accessibility: false },
        checkedAt: "2026-12-08T00:00:00.000Z",
      },
    },
  });
  const panes = renderer.root.findAll(
    (node) => node.props["data-system-settings-unavailable"] === "true",
  );
  expect(panes.map((node) => node.props["data-system-settings-pane"])).toEqual([
    "screen-recording",
    "accessibility",
  ]);
  expect(JSON.stringify(renderer.toJSON())).toContain("Privacy & Security > Accessibility");
  await act(() => renderer.unmount());
});

it("shows no pane links to someone who is not the owner", async () => {
  const renderer = await render({ ...BASE, owner: false });
  expect(
    renderer.root.findAll((node) => node.props["data-system-settings-pane"] !== undefined),
  ).toEqual([]);
  expect(JSON.stringify(renderer.toJSON())).toContain("Only the owner of ");
  await act(() => renderer.unmount());
});
