// @vitest-environment jsdom
import { EnvironmentId } from "@specweave-studio/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const update = vi.hoisted(() => vi.fn());
vi.mock("../../state/server", () => ({ serverEnvironment: { updateSettings: "update" } }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => update }));

import { CursorEnableLimits, CursorEnableRow } from "./CursorUsageEnable";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const environmentId = EnvironmentId.make("host");
const onEnabled = vi.fn();
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  onEnabled.mockReset();
  update.mockReset();
  update.mockResolvedValue({ _tag: "Success", value: {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

/** The warning is a dialog, which renders outside the host. */
const press = (text: string) =>
  act(async () => {
    [...document.body.querySelectorAll("button")]
      .find((button) => button.textContent?.trim() === text)!
      .click();
  });

describe.each([
  {
    place: "the limits card",
    view: (
      <CursorEnableLimits
        environments={[{ environmentId, label: "Office Mac" }]}
        onEnabled={onEnabled}
      />
    ),
  },
  {
    place: "the usage row",
    view: (
      <CursorEnableRow
        environmentId={environmentId}
        label="Office Mac"
        showEnvironment={false}
        onEnabled={onEnabled}
      />
    ),
  },
])("turning Cursor account usage on from $place", ({ view }) => {
  beforeEach(async () => {
    await act(async () => root.render(view));
    await press("Enable");
  });

  it("warns about a ban first, and Cancel changes nothing", async () => {
    expect(document.body.textContent).toContain("can get your account banned");
    expect(update).not.toHaveBeenCalled();
    await press("Cancel");
    expect(update).not.toHaveBeenCalled();
    expect(onEnabled).not.toHaveBeenCalled();
  });

  it("writes the setting only after Turn on", async () => {
    expect(update).not.toHaveBeenCalled();
    await press("Turn on");
    expect(update.mock.calls).toEqual([
      [{ environmentId, input: { patch: { cursorKeychainUsageEnabled: true } } }],
    ]);
    expect(onEnabled).toHaveBeenCalledTimes(1);
  });
});
