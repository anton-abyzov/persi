import { act, Suspense } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  scope: { kind: "all" } as { kind: string; label?: string },
}));

vi.mock("../components/settings/SettingsScopeContext", () => ({
  useSettingsScope: () => ({ environment: null, scope: state.scope }),
}));
vi.mock("../components/usage/UsageLimitsSection", () => ({ UsageLimitsSection: () => null }));

import { loadLocaleCatalogs, setLocalePreference, SUPPORTED_LOCALES } from "../i18n";
import { translatePhrase } from "../i18n/phrases";
import { Route } from "./settings.model-usage";

const RECONNECT = "Reconnect {machine} to see its usage.";
const CONNECT = "Connect an environment to see its usage.";

describe("Models > Usage with no machine to read (1709 AC-11)", () => {
  let renderer: ReactTestRenderer | null = null;
  const text = async () => {
    const Page = Route.options.component!;
    await act(async () => {
      renderer = create(
        <Suspense fallback={null}>
          <Page />
        </Suspense>,
      );
    });
    return renderer!.root.findByType("p").children.join("");
  };
  // The route's component loads on demand, so it is loaded before the first render.
  beforeAll(async () => {
    await Promise.all(SUPPORTED_LOCALES.map(loadLocaleCatalogs));
    await (Route.options.component as { preload?: () => Promise<unknown> }).preload?.();
  });
  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = null;
    setLocalePreference("en");
  });

  it.each(SUPPORTED_LOCALES.filter((locale) => locale !== "en"))("speaks %s", async (locale) => {
    setLocalePreference(locale);
    state.scope = { kind: "environment", label: "M5" };
    const reconnect = await text();
    expect(reconnect).toContain("M5");
    expect(reconnect).not.toBe("Reconnect M5 to see its usage.");
    expect(reconnect).toBe(translatePhrase(locale, RECONNECT).replace("{machine}", "M5"));
    act(() => renderer?.unmount());
    state.scope = { kind: "all" };
    const connect = await text();
    expect(connect).not.toBe(CONNECT);
    expect(connect).toBe(translatePhrase(locale, CONNECT));
  });

  it("keeps the English wording", async () => {
    state.scope = { kind: "environment", label: "M5" };
    expect(await text()).toBe("Reconnect M5 to see its usage.");
  });
});
