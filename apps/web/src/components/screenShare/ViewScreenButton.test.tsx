/**
 * 1490 AC-17: "View screen" shows only on a machine that reports the
 * screenShare capability (a Mac); a Windows or Linux card shows nothing.
 */
import { EnvironmentId } from "@specweave-studio/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const configs = new Map<string, unknown>();
const connection = { phase: "connected" };
vi.mock("../../state/entities", () => ({ useServerConfigs: () => configs }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    environments: [{ environmentId: "env-m1", connection: { phase: connection.phase } }],
  }),
}));
vi.mock("./ScreenViewerRun", () => ({ ScreenViewerRun: () => null }));

const { ViewScreenButton } = await import("./ViewScreenButton");

const M1 = EnvironmentId.make("env-m1");
const withCapabilities = (capabilities: Record<string, unknown>) =>
  configs.set(M1, { environment: { capabilities } });
const render = () => renderToStaticMarkup(<ViewScreenButton environmentId={M1} name="m1" />);

describe("View screen (1490 AC-17)", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
  });
  afterEach(() => {
    configs.clear();
    connection.phase = "connected";
    vi.unstubAllGlobals();
  });

  it("renders nothing for a machine without the screenShare capability", () => {
    expect(render()).toBe("");
    // Windows and Linux servers report false.
    withCapabilities({ screenShare: false });
    expect(render()).toBe("");
    // An older server that does not say at all.
    withCapabilities({});
    expect(render()).toBe("");
  });

  it("shows the button for a machine that reports it", () => {
    withCapabilities({ screenShare: true });
    const html = render();
    expect(html).toContain("data-view-screen");
    expect(html).toContain("View screen");
    // Nothing was read yet: it works as before.
    expect(html).toContain('data-view-screen-state="unknown"');
    expect(html).not.toContain("disabled=");
  });

  it("is disabled for a machine known only from before it went offline (2081)", () => {
    withCapabilities({ screenShare: true });
    connection.phase = "reconnecting";
    const html = render();
    expect(html).toContain('data-view-screen-state="offline"');
    expect(html).toContain("disabled=");
  });
});
