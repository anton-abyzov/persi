import { DEFAULT_CLIENT_SETTINGS } from "@specweave-studio/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function getTestWindow(): Window & typeof globalThis {
  const localStorage = createLocalStorageStub();
  const testWindow = {
    localStorage,
  } as Window & typeof globalThis;
  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("localStorage", localStorage);
  return testWindow;
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("clientPersistenceStorage", () => {
  it("persists client settings in browser storage", async () => {
    getTestWindow();
    const { readBrowserClientSettings, writeBrowserClientSettings } =
      await import("./clientPersistenceStorage");
    const settings = {
      ...DEFAULT_CLIENT_SETTINGS,
      timestampFormat: "24-hour" as const,
    };

    writeBrowserClientSettings(settings);

    expect(readBrowserClientSettings()).toEqual(settings);
  });

  it.each(["not-json", '{"wordWrap":"invalid"}'])(
    "does not treat invalid saved settings as absent: %s",
    async (value) => {
      const testWindow = getTestWindow();
      testWindow.localStorage.setItem("studio:client-settings:v1", value);
      const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

      expect(() => readBrowserClientSettings()).toThrow(
        expect.objectContaining({
          _tag: "LocalStorageOperationError",
          operation: "decode",
          storageKey: "studio:client-settings:v1",
        }),
      );
      expect(testWindow.localStorage.getItem("studio:client-settings:v1")).toBe(value);
    },
  );

  it("preserves saved settings across a transient read failure", async () => {
    const testWindow = getTestWindow();
    const settings = { ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "12-hour" as const };
    testWindow.localStorage.setItem("studio:client-settings:v1", JSON.stringify(settings));
    // Loaded first: loading reads which account this tab shows (2005).
    const { readBrowserClientSettings } = await import("./clientPersistenceStorage");
    const write = vi.spyOn(testWindow.localStorage, "setItem");
    const failure = new Error("storage unavailable");
    vi.spyOn(testWindow.localStorage, "getItem").mockImplementationOnce(() => {
      throw failure;
    });

    expect(() => readBrowserClientSettings()).toThrow(
      expect.objectContaining({
        _tag: "LocalStorageOperationError",
        operation: "read",
        storageKey: "studio:client-settings:v1",
        cause: failure,
      }),
    );
    expect(readBrowserClientSettings()).toEqual(settings);
    expect(write).not.toHaveBeenCalled();
  });

  it("defaults word wrap on and discards obsolete wrapping preferences", async () => {
    const testWindow = getTestWindow();
    testWindow.localStorage.setItem(
      "studio:client-settings:v1",
      JSON.stringify({
        chatWordWrap: false,
        diffWordWrap: false,
      }),
    );
    const { readBrowserClientSettings } = await import("./clientPersistenceStorage");
    const settings = readBrowserClientSettings();

    expect(settings).toEqual(
      expect.objectContaining({
        wordWrap: true,
      }),
    );
    expect(settings).not.toHaveProperty("chatWordWrap");
    expect(settings).not.toHaveProperty("diffWordWrap");
  });

  it("keeps the default diff file state across reloads and defaults it to collapsed", async () => {
    const testWindow = getTestWindow();
    const { readBrowserClientSettings, writeBrowserClientSettings } =
      await import("./clientPersistenceStorage");

    testWindow.localStorage.setItem("studio:client-settings:v1", JSON.stringify({}));
    expect(readBrowserClientSettings()?.diffFilesCollapsed).toBe(true);

    writeBrowserClientSettings({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: true });
    expect(readBrowserClientSettings()?.diffFilesCollapsed).toBe(true);

    writeBrowserClientSettings({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
    expect(readBrowserClientSettings()?.diffFilesCollapsed).toBe(false);
  });

  it("keeps the diff layout across reloads and defaults it to stacked", async () => {
    const testWindow = getTestWindow();
    const { readBrowserClientSettings, writeBrowserClientSettings } =
      await import("./clientPersistenceStorage");

    expect(readBrowserClientSettings()).toBeNull();
    testWindow.localStorage.setItem("studio:client-settings:v1", JSON.stringify({}));
    expect(readBrowserClientSettings()?.diffLayout).toBe("stacked");

    writeBrowserClientSettings({ ...DEFAULT_CLIENT_SETTINGS, diffLayout: "split" });
    expect(readBrowserClientSettings()?.diffLayout).toBe("split");
  });

  it("keeps one account's own settings apart and shares the look (2005, AC-08)", async () => {
    const testWindow = getTestWindow();
    const first = {
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-12-01T00:00:00.000Z",
      projectCoordinatorMachines: { "project-1": "machine-1" },
      timestampFormat: "24-hour" as const,
    };
    testWindow.localStorage.setItem("studio:client-settings:v1", JSON.stringify(first));
    testWindow.localStorage.setItem(
      "specwithcode.accounts.v1",
      JSON.stringify({ active: "second", legacy: "first", accounts: [] }),
    );
    const { readBrowserClientSettings, writeBrowserClientSettings } =
      await import("./clientPersistenceStorage");

    // The second account starts with the shared look and none of the first one's data.
    const second = readBrowserClientSettings()!;
    expect(second.timestampFormat).toBe("24-hour");
    expect(second.onboardingCompletedAt).toBe(DEFAULT_CLIENT_SETTINGS.onboardingCompletedAt);
    expect(second.projectCoordinatorMachines).toEqual({});

    writeBrowserClientSettings({
      ...second,
      onboardingCompletedAt: "2026-12-20T00:00:00.000Z",
      timestampFormat: "12-hour",
    });
    expect(readBrowserClientSettings()?.onboardingCompletedAt).toBe("2026-12-20T00:00:00.000Z");
    // The first account keeps its own data under today's name, with the new look.
    const stored = JSON.parse(testWindow.localStorage.getItem("studio:client-settings:v1")!);
    expect(stored.onboardingCompletedAt).toBe(first.onboardingCompletedAt);
    expect(stored.projectCoordinatorMachines).toEqual(first.projectCoordinatorMachines);
    expect(stored.timestampFormat).toBe("12-hour");
  });
});
