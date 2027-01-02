// @vitest-environment jsdom
import type {
  ConnectDevice,
  ConnectDeviceRequest,
  ConnectDevicesSnapshot,
} from "@specweave-studio/contracts/connectDevices";
import * as Effect from "effect/Effect";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** One machine's device list and this window's stored key, as the hosts see them. */
const world = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    pending: [] as ConnectDeviceRequest[],
    /** The waiting list of a second machine, for a change of primary machine. */
    otherPending: [] as ConnectDeviceRequest[],
    primary: "env-oak",
    target: "here" as string | null,
    owner: true,
    connected: true,
    primaryUrl: "http://127.0.0.1:4100/",
    managed: true,
    approving: null as Promise<void> | null,
    writes: [] as string[],
    notices: [] as string[],
    observed: [] as string[],
    errors: [] as Array<{ title: string; description: string; timeout: number }>,
    transportFailure: false,
    canApprove: true,
    /** A machine whose list cannot be read, and one whose answer is held back. */
    failing: null as string | null,
    held: null as { environmentId: string; release: Promise<void> } | null,
    log: [] as string[],
    /** What the machine keeps of Later; undefined for a machine that keeps none. */
    machineLater: undefined as string[] | undefined,
    laterFails: false,
    /** The machine answers Later but keeps nothing: the request had just ended. */
    laterKeepsNothing: false,
    key: null as { thumbprint: string } | null,
    environments: [] as Array<{
      environmentId: string;
      label: string;
      connection: { deviceApprovalCode?: string; phase?: string };
    }>,
  };
  return {
    state,
    listeners,
    setEnvironments(next: typeof state.environments) {
      state.environments = next;
      for (const listener of listeners) listener();
    },
    setPrimary(next: string) {
      state.primary = next;
      for (const listener of listeners) listener();
    },
  };
});

vi.mock("../../environments/primary/target", () => ({
  readPrimaryEnvironmentTarget: () => ({
    source: world.state.managed ? "desktop-managed" : "window-origin",
    target: { httpBaseUrl: "http://127.0.0.1:4100/" },
  }),
}));
vi.mock("../../lib/backgroundActivityReporter", async (original) => ({
  ...(await original<typeof import("../../lib/backgroundActivityReporter")>()),
  backgroundActivityClientId: () => "here",
  appClientId: (id: string) => id,
}));
vi.mock("../../threadNotifications", () => ({ isNotificationOwner: () => world.state.owner }));
vi.mock("../../notificationTarget", async (original) => ({
  ...(await original<typeof import("../../notificationTarget")>()),
  readNotificationTarget: async () => ({
    status: world.state.target === "unknown" ? "unknown" : "known",
    target: world.state.target === null ? null : { clientId: world.state.target },
  }),
}));

// 1724: the "Approve from" button reads this machine's fleet; its own test covers it.
vi.mock("./ApproveFromFleetMachine", () => ({ ApproveFromFleetMachine: () => null }));
vi.mock("@clerk/react", () => ({ useUser: () => ({ user: null }) }));
vi.mock("../../cloud/publicConfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cloud/publicConfig")>()),
  hasCloudPublicConfig: () => false,
}));
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: async () => false }));
vi.mock("../ui/toast", () => ({
  toastManager: {
    add: (toast: { type: string; title: string; description: string; timeout: number }) => {
      if (toast.type === "error") world.state.errors.push(toast);
      world.state.observed.push(toast.title);
    },
    close: () => {},
  },
  stackedThreadToast: (toast: unknown) => toast,
}));
vi.mock("../../state/entities", () => ({
  useServerConfigs: () =>
    new Map(
      ["env-oak", "env-elm"].map((id) => [
        id,
        { environment: { capabilities: { deviceApproval: true } } },
      ]),
    ),
}));
vi.mock("../../state/environments", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    world.listeners.add(listener);
    return () => world.listeners.delete(listener);
  };
  return {
    usePrimaryEnvironmentId: () => useSyncExternalStore(subscribe, () => world.state.primary),
    usePrimaryEnvironment: () => {
      const environmentId = useSyncExternalStore(subscribe, () => world.state.primary);
      useSyncExternalStore(subscribe, () => world.state.environments);
      return {
        environmentId,
        entry: {
          target: {
            _tag: "PrimaryConnectionTarget",
            environmentId,
            httpBaseUrl: world.state.primaryUrl,
          },
        },
        connection: { phase: world.state.connected ? "connected" : "offline" },
      };
    },
    useEnvironments: () => ({
      environments: useSyncExternalStore(subscribe, () => world.state.environments),
    }),
  };
});
vi.mock("../../cloud/dpop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cloud/dpop")>()),
  readStoredBrowserDpopKey: () => Effect.succeed(world.state.key),
}));
vi.mock("../../studio/connectDevices", async () => {
  const logic = await import("../../studio/connectDevices.logic");
  const CODES: Record<string, string> = { K7QX2M: "request-a", P4RT9W: "request-b" };
  const snapshot = (environmentId: string): ConnectDevicesSnapshot => ({
    machine: environmentId === "env-oak" ? "Oak" : "Elm",
    health: "ok",
    devices: [],
    pending: [...(environmentId === "env-oak" ? world.state.pending : world.state.otherPending)],
    needsReview: false,
    notices: world.state.notices.map((message) => ({ id: message, message, at: first.askedAt })),
    canApprove: world.state.canApprove,
    canRepair: true,
    ...(environmentId === "env-oak" && world.state.machineLater !== undefined
      ? { later: [...world.state.machineLater] }
      : {}),
  });
  return {
    ...logic,
    connectDevices: {
      list: async (environmentId: string) => {
        if (world.state.failing === environmentId) throw new Error(`${environmentId} is offline`);
        if (world.state.held?.environmentId === environmentId) await world.state.held.release;
        return snapshot(environmentId);
      },
      approve: async (environmentId: string, code: string) => {
        world.state.writes.push(environmentId);
        await world.state.approving;
        if (world.state.transportFailure) throw new Error("transport unavailable");
        const list = environmentId === "env-oak" ? "pending" : "otherPending";
        const id = CODES[code.replace(/[\s-]/g, "").toUpperCase()];
        const match = world.state[list].find((request) => request.id === id);
        if (match === undefined) return { status: "not-found" };
        world.state.log.push(`approve ${match.id}`);
        world.state[list] = world.state[list].filter((request) => request.id !== match.id);
        const device: ConnectDevice = {
          key: `jkt:${match.id}`,
          kind: match.kind,
          label: match.label,
          named: true,
          deviceType: "mobile",
          system: "iOS",
          app: "Persi",
          ...(match.shortId === undefined ? {} : { shortId: match.shortId }),
          approvedAt: "2026-11-19T06:00:00.000Z",
          approvedBy: "this machine",
          keptByUpdate: false,
        };
        return { status: "approved", device };
      },
      later: async (environmentId: string, requests: ReadonlyArray<string>) => {
        if (world.state.laterFails) throw new Error("offline");
        world.state.log.push(`later ${environmentId} ${requests.join(" ")}`);
        // The machine keeps the device of each request that still waits.
        const devices = world.state.pending.flatMap((request) =>
          requests.includes(request.id) && request.device ? [request.device] : [],
        );
        if (!world.state.laterKeepsNothing)
          world.state.machineLater = [...(world.state.machineLater ?? []), ...devices];
        return { done: true };
      },
      deny: async (_environmentId: string, requestId: string) => {
        world.state.log.push(`deny ${requestId}`);
        world.state.pending = world.state.pending.filter((request) => request.id !== requestId);
        return { denied: true };
      },
    },
  };
});

import {
  RemoteWaitingDevices,
  DeviceApprovalNoticesHost,
  DeviceApprovalPromptHost,
  DeviceWaitingForApprovalHost,
  useConnectDevices,
} from "./ConnectDeviceHosts";
import { usePrimaryEnvironmentId } from "../../state/environments";

const phone = (id: string, shortId: string, askedAt: string): ConnectDeviceRequest => ({
  id,
  kind: "connect",
  label: "iPhone",
  named: true,
  deviceType: "mobile",
  system: "iOS",
  app: "Persi",
  shortId,
  device: `reference-of-${id}`,
  askedAt,
  expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
});
const first = phone("request-a", "TSKR", "2026-11-19T06:00:00.000Z");
const second = phone("request-b", "9229", "2026-11-19T06:01:00.000Z");

let root: Root | null = null;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const mount = async (host: () => React.ReactElement) => {
  const container = document.createElement("div");
  document.body.append(container);
  await act(async () => {
    root = createRoot(container);
    root.render(host());
    await settle();
  });
};
const unmount = async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
};
/** The host reads the machine again when the window comes back into view. */
const machineChanged = async () => {
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
  });
};

const prompt = () => document.querySelector<HTMLElement>("[data-device-approval-prompt]");
const rows = () =>
  [...document.querySelectorAll<HTMLElement>("[data-device-approval-row]")].map(
    (row) => row.dataset.deviceApprovalRow,
  );
const button = (name: string) =>
  [...prompt()!.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent === name,
  )!;
const press = async (name: string) => {
  await act(async () => {
    button(name).click();
    await settle();
    await settle();
  });
};
const type = async (code: string) => {
  const box = prompt()!.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, code);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  world.state.target = "here";
  world.state.owner = true;
  world.state.primaryUrl = "http://127.0.0.1:4100/";
  world.state.managed = true;
  world.state.connected = true;
  world.state.approving = null;
  world.state.writes = [];
  world.state.notices = [];
  world.state.observed = [];
  world.state.errors = [];
  world.state.transportFailure = false;
  world.state.canApprove = true;
  world.state.pending = [];
  world.state.otherPending = [];
  world.state.primary = "env-oak";
  world.state.failing = null;
  world.state.held = null;
  world.state.log = [];
  world.state.machineLater = undefined;
  world.state.laterFails = false;
  world.state.laterKeepsNothing = false;
  world.state.key = null;
  world.state.environments = [];
  // An empty list, not a cleared one: with nothing stored the store reads its session copy.
  localStorage.setItem("specwithcode:connect-device-later", "{}");
});
afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a new device opens the pop-up for itself, not for the ones put off", () => {
  /** A was put off with Later, then B asked: the pop-up is back with B only. */
  const putOffThenNewDevice = async () => {
    world.state.pending = [first];
    await mount(() => <DeviceApprovalPromptHost />);
    expect(rows()).toEqual(["request-a"]);
    await press("Later");
    expect(prompt()).toBeNull();
    world.state.pending = [first, second];
    await machineChanged();
    expect(rows()).toEqual(["request-b"]);
  };

  it("lists only the new device and closes once it is allowed", async () => {
    await putOffThenNewDevice();
    await type("P4R-T9W");
    await press("Allow");
    expect(world.state.log).toEqual(["approve request-b"]);
    // The one put off still waits, quietly.
    expect(world.state.pending.map((request) => request.id)).toEqual(["request-a"]);
    expect(prompt()).toBeNull();
  });

  it("still takes the code of a device put off: the code picks the device", async () => {
    await putOffThenNewDevice();
    await type("K7QX2M");
    await press("Allow");
    expect(world.state.log).toEqual(["approve request-a"]);
    expect(rows()).toEqual(["request-b"]);
  });

  it("puts the new device off too and stays closed after a restart", async () => {
    await putOffThenNewDevice();
    await press("Later");
    expect(prompt()).toBeNull();
    await machineChanged();
    expect(prompt()).toBeNull();
    await unmount();
    await mount(() => <DeviceApprovalPromptHost />);
    expect(prompt()).toBeNull();
    expect(world.state.pending.map((request) => request.id)).toEqual(["request-a", "request-b"]);
  });

  it("stays closed when a device put off asks again with a new request and code", async () => {
    await putOffThenNewDevice();
    await press("Later");
    world.state.pending = [
      { ...first, id: "request-a2" },
      { ...second, id: "request-b2" },
    ];
    await machineChanged();
    expect(prompt()).toBeNull();
    await unmount();
    await mount(() => <DeviceApprovalPromptHost />);
    expect(prompt()).toBeNull();
  });

  it("opens once for a device put off that comes back with a new key", async () => {
    world.state.pending = [first];
    await mount(() => <DeviceApprovalPromptHost />);
    await press("Later");
    // Same name and short ID, another key: the machine sees a new device.
    const rekeyed = { ...first, id: "request-a3", device: "reference-of-a-new-key" };
    world.state.pending = [rekeyed, second];
    await machineChanged();
    expect(rows()).toEqual(["request-a3", "request-b"]);
    await press("Later");
    world.state.pending = [{ ...rekeyed, id: "request-a4" }, second];
    await machineChanged();
    expect(prompt()).toBeNull();
  });

  it("closes by itself when the new device stops waiting", async () => {
    await putOffThenNewDevice();
    world.state.pending = [first];
    await machineChanged();
    expect(prompt()).toBeNull();
  });

  it("never opens on one machine from the last machine's list", async () => {
    // Elm has A waiting, put off with Later.
    world.state.otherPending = [first];
    world.state.primary = "env-elm";
    await mount(() => <DeviceApprovalPromptHost />);
    await press("Later");
    expect(prompt()).toBeNull();
    // On Oak another device waits, and its pop-up opens.
    world.state.pending = [second];
    await act(async () => {
      world.setPrimary("env-oak");
      await settle();
    });
    expect(rows()).toEqual(["request-b"]);
    // Back on Elm nothing new asked: A stays put off.
    await act(async () => {
      world.setPrimary("env-elm");
      await settle();
    });
    await machineChanged();
    expect(prompt()).toBeNull();
  });
});

describe("the waiting card reads this device's ID once a machine waits (1406)", () => {
  it("reads the ID when a machine starts waiting, without a reload", async () => {
    // The window opens before sign-in: no key yet, nothing waiting.
    await mount(() => <DeviceWaitingForApprovalHost />);
    expect(document.querySelector("[data-device-waiting]")).toBeNull();
    // Sign-in makes the key, then a machine asks this device to wait for approval.
    world.state.key = { thumbprint: "NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs" };
    await act(async () => {
      world.setEnvironments([
        { environmentId: "env-oak", label: "Oak", connection: { deviceApprovalCode: "K7QX2M" } },
      ]);
      await settle();
    });
    await act(settle);
    expect(document.body.textContent).toContain("This device's ID is TSKR.");
  });
});

describe("a machine's device list and error stay with that machine (1406)", () => {
  /** What Settings > Machines reads from the hook for the primary machine. */
  function ListState() {
    const { snapshot, error } = useConnectDevices(usePrimaryEnvironmentId(), true);
    return (
      <p data-list-state>
        {snapshot?.machine ?? "loading"} / {error ?? "no error"}
      </p>
    );
  }
  const state = () => document.querySelector("[data-list-state]")!.textContent;

  it("shows neither the last machine's list nor its error while the next one loads", async () => {
    let release = () => {};
    await mount(() => <ListState />);
    expect(state()).toBe("Oak / no error");
    world.state.failing = "env-oak";
    await machineChanged();
    expect(state()).toBe("Oak / env-oak is offline");
    world.state.held = {
      environmentId: "env-elm",
      release: new Promise<void>((resolve) => (release = resolve)),
    };
    await act(async () => {
      world.setPrimary("env-elm");
      await settle();
    });
    expect(state()).toBe("loading / no error");
    await act(async () => {
      release();
      await settle();
    });
    expect(state()).toBe("Elm / no error");
  });
});

describe("Later kept by the machine (1447)", () => {
  const forgetThisWindow = () => localStorage.setItem("specwithcode:connect-device-later", "{}");

  it("tells the machine, so another window of it stays closed too", async () => {
    world.state.machineLater = [];
    world.state.pending = [first];
    await mount(() => <DeviceApprovalPromptHost />);
    expect(prompt()!.querySelector("[data-device-approval-count]")!.textContent).toBe(
      "Deny turns it away for a day. Later hides this request for Oak across devices.",
    );
    await press("Later");
    expect(world.state.log).toEqual(["later env-oak request-a"]);
    expect(prompt()).toBeNull();
    // Another window of the same machine: nothing in its own storage.
    await unmount();
    forgetThisWindow();
    await mount(() => <DeviceApprovalPromptHost />);
    expect(prompt()).toBeNull();
    // The device still waits on the machine; a new device still opens the pop-up for itself.
    expect(world.state.pending.map((request) => request.id)).toEqual(["request-a"]);
    world.state.pending = [first, second];
    await machineChanged();
    expect(rows()).toEqual(["request-b"]);
  });

  const stored = () => localStorage.getItem("specwithcode:connect-device-later") ?? "";

  it("stores nothing in this window, so the machine alone can end Later", async () => {
    world.state.machineLater = [];
    world.state.pending = [first];
    await mount(() => <DeviceApprovalPromptHost />);
    await press("Later");
    expect(prompt()).toBeNull();
    expect(stored()).not.toContain("reference-of-request-a");
    await machineChanged();
    expect(prompt()).toBeNull();
    // Allowed and removed elsewhere, and asking again between two list reads:
    // the machine ended Later, and the new request shows in this same window.
    world.state.machineLater = [];
    world.state.pending = [{ ...first, id: "request-a2" }];
    await machineChanged();
    expect(rows()).toEqual(["request-a2"]);
  });

  it("ignores what an older build stored once the machine keeps Later", async () => {
    world.state.pending = [first];
    await mount(() => <DeviceApprovalPromptHost />);
    await press("Later");
    expect(stored()).toContain("reference-of-request-a");
    await unmount();
    // The machine was updated and lists nothing: the old copy hides nothing.
    world.state.machineLater = [];
    await mount(() => <DeviceApprovalPromptHost />);
    expect(rows()).toEqual(["request-a"]);
  });

  it("keeps Later in this window for a machine that keeps none, and stores none for one that could not be told", async () => {
    world.state.pending = [first];
    await mount(() => <DeviceApprovalPromptHost />);
    expect(prompt()!.querySelector("[data-device-approval-count]")!.textContent).toBe(
      "Deny turns it away for a day.",
    );
    await press("Later");
    // An older machine is never asked.
    expect(world.state.log).toEqual([]);
    expect(prompt()).toBeNull();
    await unmount();

    world.state.machineLater = [];
    world.state.laterFails = true;
    world.state.pending = [second];
    await mount(() => <DeviceApprovalPromptHost />);
    await press("Later");
    expect(prompt()).toBeNull();
    await machineChanged();
    expect(prompt()).toBeNull();
    // Not told: closed for this request in this window, and nothing stored to outlive it.
    expect(stored()).not.toContain("reference-of-request-b");
    world.state.pending = [{ ...second, id: "request-b2" }];
    await machineChanged();
    expect(rows()).toEqual(["request-b2"]);
  });
});

describe("remote approval requires deliberate navigation", () => {
  it("only the named Settings form can submit a remote code, even when this app wins the election", async () => {
    world.state.environments = [
      { environmentId: "env-elm", label: "Oak", connection: { phase: "connected" } },
    ];
    world.state.otherPending = [first];
    world.state.pending = [second];
    await mount(() => (
      <>
        <DeviceApprovalNoticesHost />
        <RemoteWaitingDevices />
      </>
    ));
    expect(prompt()).toBeNull();
    const form = document.querySelector<HTMLFormElement>("[data-device-code-form]")!;
    expect(form.textContent).toContain("code for Elm");
    const submit = async (code: string) => {
      const box = form.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, code);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => form.requestSubmit());
    };
    await submit("P4R-T9W");
    expect(world.state.log).toEqual([]);
    expect(form.textContent).toContain("asked for Elm");
    await submit("K7Q-X2M");
    expect(world.state.writes).toEqual(["env-elm", "env-elm"]);
    expect(world.state.log).toEqual(["approve request-a"]);
    expect(world.state.pending).toEqual([second]);
    expect(world.state.otherPending).toEqual([]);
    expect(document.querySelector("[data-device-code-form]")).toBeNull();
  });

  it("stays away from a machine this window waits on itself", async () => {
    world.state.environments = [
      {
        environmentId: "env-elm",
        label: "Elm",
        connection: { phase: "connected", deviceApprovalCode: "H8L2QF" },
      },
    ];
    world.state.otherPending = [first];
    await mount(() => <DeviceApprovalNoticesHost />);
    expect(prompt()).toBeNull();
  });
});

describe("one active approval surface", () => {
  const remote = () => {
    world.state.environments = [
      { environmentId: "env-elm", label: "Elm", connection: { phase: "connected" } },
    ];
    world.state.otherPending = [first];
  };

  it("keeps remote requests quiet across every election but announces completed approvals once", async () => {
    remote();
    world.state.notices = ["Test approval completed"];
    await mount(() => <DeviceApprovalNoticesHost />);
    for (const target of ["here", "elsewhere", null, "unknown"]) {
      world.state.target = target;
      await machineChanged();
      expect(prompt()).toBeNull();
    }
    expect(world.state.observed).toEqual(["Test approval completed"]);
    expect(world.state.log).toEqual([]);
  });

  it("keeps the local owner independent of the thread election, permission loss and failed reads", async () => {
    world.state.pending = [first];
    world.state.target = "elsewhere";
    world.state.owner = false;
    await mount(() => <DeviceApprovalPromptHost />);
    expect(prompt()).toBeNull();
    world.state.owner = true;
    world.state.canApprove = false;
    await machineChanged();
    expect(prompt()).toBeNull();
    world.state.canApprove = true;
    await machineChanged();
    expect(rows()).toEqual([first.id]);
    world.state.failing = "env-oak";
    await machineChanged();
    expect(prompt()).toBeNull();
    expect(world.state.log).toEqual([]);
  });

  it("rejects a remote primary, an unmanaged tunnel and a different local backend", async () => {
    world.state.pending = [first];
    world.state.notices = ["Approval completed on the browser primary"];
    world.state.primaryUrl = "https://other.invalid/";
    await mount(() => <DeviceApprovalPromptHost />);
    expect(prompt()).toBeNull();
    expect(world.state.observed).toEqual(["Approval completed on the browser primary"]);
    const redraw = async () => act(async () => world.setEnvironments([]));
    world.state.primaryUrl = "http://127.0.0.1:4200/";
    await redraw();
    expect(prompt()).toBeNull();
    world.state.primaryUrl = "http://127.0.0.1:4100/";
    world.state.managed = false;
    await redraw();
    expect(prompt()).toBeNull();
    world.state.managed = true;
    await redraw();
    expect(rows()).toEqual([first.id]);
    world.state.connected = false;
    await redraw();
    expect(prompt()).toBeNull();
    world.state.machineLater = [first.device!];
    world.state.connected = true;
    await redraw();
    expect(prompt()).toBeNull();
  });

  it("keeps remote requests discoverable in Settings without an interrupt", async () => {
    remote();
    world.state.target = "elsewhere";
    await mount(() => (
      <>
        <DeviceApprovalNoticesHost />
        <RemoteWaitingDevices />
      </>
    ));
    expect(prompt()).toBeNull();
    expect(document.querySelector("[data-connect-devices-waiting]")?.textContent).toContain(
      "code for Elm",
    );
    world.state.canApprove = false;
    await machineChanged();
    expect(document.querySelector("[data-connect-devices-waiting]")).toBeNull();
    expect(world.state.log).toEqual([]);
  });

  it("does not stack or dismiss a second host even for identical request IDs", async () => {
    remote();
    world.state.pending = [first];
    world.state.machineLater = [];
    await mount(() => (
      <>
        <DeviceApprovalPromptHost />
        <DeviceApprovalNoticesHost />
      </>
    ));
    expect(rows()).toEqual([first.id]);
    expect(prompt()?.textContent).toContain("code for Oak");
    await press("Later");
    expect(world.state.log).toEqual(["later env-oak request-a"]);
    await machineChanged();
    expect(prompt()).toBeNull();
    expect(world.state.otherPending).toEqual([first]);
  });

  it("keeps the local draft on a remote list or election change, resets on local replacement", async () => {
    remote();
    world.state.pending = [first];
    await mount(() => (
      <>
        <DeviceApprovalPromptHost />
        <DeviceApprovalNoticesHost />
      </>
    ));
    const active = prompt();
    expect(active?.textContent).toContain("code for Oak");
    await type("ABC");
    world.state.target = "elsewhere";
    world.state.otherPending = [first, second];
    await machineChanged();
    expect(prompt() === active).toBe(true);
    expect(rows()).toEqual([first.id]);
    expect(prompt()?.querySelector("input")?.value).toBe("ABC");
    world.state.pending = [first, second];
    await machineChanged();
    expect(rows()).toEqual([first.id, second.id]);
    expect(prompt()?.querySelector("input")?.value).toBe("");
  });

  it("keeps a pending answer visible through Later and Escape and refreshes sibling Settings on retry", async () => {
    world.state.pending = [first];
    world.state.machineLater = [];
    let release!: () => void;
    world.state.approving = new Promise<void>((resolve) => {
      release = resolve;
    });
    function SettingsProbe() {
      const { snapshot } = useConnectDevices(usePrimaryEnvironmentId(), true);
      return <output data-sibling="">{snapshot?.pending.length}</output>;
    }
    await mount(() => (
      <>
        <DeviceApprovalPromptHost />
        <SettingsProbe />
      </>
    ));
    await type("P4RT9W");
    const allow = button("Allow");
    await act(async () => {
      allow.click();
      allow.click();
      button("Later").click();
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(world.state.writes).toEqual(["env-oak"]);
    expect(world.state.log).toEqual([]);
    expect(button("Later").disabled).toBe(true);
    expect(prompt()?.querySelector('[data-slot="dialog-close"]')).toBeNull();
    await act(async () => release());
    expect(prompt()?.textContent).toContain("asked for Oak");
    expect(world.state.errors).toEqual([]);
    expect(button("Later").disabled).toBe(false);
    expect(document.querySelector("[data-sibling]")?.textContent).toBe("1");
    await type("K7QX2M");
    await press("Allow");
    expect(world.state.log).toEqual(["approve request-a"]);
    expect(prompt()).toBeNull();
    expect(document.querySelector("[data-sibling]")?.textContent).toBe("0");
  });

  it("reports a refusal after losing focus and remounting without bringing the input back", async () => {
    world.state.pending = [first];
    let release!: () => void;
    world.state.approving = new Promise<void>((resolve) => {
      release = resolve;
    });
    await mount(() => <DeviceApprovalPromptHost />);
    await type("P4RT9W");
    await press("Allow");
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(prompt()).toBeNull();
    vi.mocked(document.hasFocus).mockReturnValue(true);
    await machineChanged();
    expect(prompt()?.querySelector("input")?.value).toBe("");
    await act(async () => release());
    expect(world.state.errors).toMatchObject([
      { title: "Oak", description: expect.stringContaining("asked for Oak"), timeout: 0 },
    ]);
    expect(button("Allow").disabled).toBe(true);
    await type("K7QX2M");
    await press("Allow");
    expect(world.state.log).toEqual(["approve request-a"]);
  });

  it.each(["local", "remote"])(
    "reports a lost %s answer even when refreshing the list also fails",
    async (source) => {
      const local = source === "local";
      if (local) world.state.pending = [first];
      else remote();
      await mount(() => (local ? <DeviceApprovalPromptHost /> : <RemoteWaitingDevices />));
      const form = document.querySelector<HTMLFormElement>("[data-device-code-form]")!;
      const input = form.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          "TEST23",
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const target = local ? "env-oak" : "env-elm";
      world.state.failing = target;
      world.state.transportFailure = true;
      await act(async () => form.requestSubmit());
      expect(form.isConnected).toBe(false);
      expect(world.state.errors).toMatchObject([
        {
          title: local ? "Oak" : "Elm",
          description: expect.stringContaining("Refresh Machines"),
          timeout: 0,
        },
      ]);
      expect(world.state.writes).toEqual([target]);
      expect(world.state.log).toEqual([]);
      world.state.failing = null;
      world.state.transportFailure = false;
      await machineChanged();
      expect(document.querySelector<HTMLInputElement>("[data-device-code-form] input")?.value).toBe(
        "",
      );
      if (!local) expect(prompt()).toBeNull();
    },
  );

  it("drops an obsolete prompt immediately on owner change and rechecks before restoring", async () => {
    let changed: ((owner: boolean) => void) | undefined;
    vi.stubGlobal("desktopBridge", {
      onNotificationOwnerChange: (fn: (owner: boolean) => void) => {
        changed = fn;
        return () => {
          changed = undefined;
        };
      },
    });
    world.state.pending = [first];
    await mount(() => <DeviceApprovalPromptHost />);
    expect(rows()).toEqual([first.id]);
    world.state.owner = false;
    await act(async () => changed?.(false));
    expect(prompt()).toBeNull();
    world.state.pending = [second];
    world.state.owner = true;
    await act(async () => changed?.(true));
    expect(rows()).toEqual([second.id]);
    await unmount();
    expect(changed).toBeUndefined();
  });

  it("excludes expired requests and clears input on replacement or loss of focus", async () => {
    world.state.pending = [{ ...first, expiresAt: new Date(0).toISOString() }];
    await mount(() => <DeviceApprovalPromptHost />);
    expect(prompt()).toBeNull();
    world.state.pending = [first];
    await machineChanged();
    await type("ABC");
    world.state.pending = [second];
    await machineChanged();
    expect(prompt()?.querySelector("input")?.value).toBe("");
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(prompt()).toBeNull();
    expect(world.state.log).toEqual([]);
  });
});
