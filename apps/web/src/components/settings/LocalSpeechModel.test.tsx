import type { SpeechModelStatus } from "@specweave-studio/contracts";
import {
  LIVE_AGENT_DEFAULT_CONFIG,
  type LiveAgentConfig,
  type LiveAgentConfigPatch,
} from "@specweave-studio/shared/liveAgent/protocol";
import { act, useState, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const tx = (text: string, values?: Readonly<Record<string, string | number>>): string =>
  text.replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name] ?? ""));
vi.mock("../../i18n", () => ({ useTx: () => tx }));
vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SettingsRow: (props: { title: ReactNode; control?: ReactNode; children?: ReactNode }) => (
    <section>
      <h3>{props.title}</h3>
      {props.control}
      {props.children}
    </section>
  ),
}));
vi.mock("../ui/button", () => ({
  Button: (props: React.ComponentProps<"button">) => <button type="button" {...props} />,
}));
vi.mock("../ui/radio-group", () => ({
  RadioGroup: (props: {
    value: string;
    onValueChange: (v: string) => void;
    children: ReactNode;
  }) => (
    <div role="radiogroup" data-value={props.value} data-change={props.onValueChange}>
      {props.children}
    </div>
  ),
  Radio: ({ value, disabled }: { value: string; disabled?: boolean }) => (
    <span data-slot="radio" data-radio={value} data-disabled={disabled === true} />
  ),
}));
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: async () => true }));

// The host: what the signed-in person may do there, and what the model status reads.
const host = vi.hoisted(() => ({
  scopes: new Set<string>(),
  status: null as SpeechModelStatus | null,
  commands: {} as Record<string, ReturnType<typeof vi.fn>>,
  refresh: vi.fn(),
}));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "env-mac" }));
vi.mock("../../state/entities", () => ({ useServerConfigs: () => new Map() }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (_id: string, scope: string) => host.scopes.has(scope),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data: atom === null ? null : host.status,
    dataUpdatedAt: 0,
    error: null,
    refresh: host.refresh,
  }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    speechModelStatus: (input: unknown) => ({ read: input }),
    downloadSpeechModel: "download",
    cancelSpeechModel: "cancel",
    verifySpeechModel: "verify",
    removeSpeechModel: "remove",
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => host.commands[command],
}));

import { JarvisSpeechSetup } from "./JarvisSpeechSetup";
import {
  helperRunsLocalSpeech,
  LocalSpeechSeam,
  localSpeechOption,
  WithLocalSpeech,
} from "./LocalSpeechModel";
import { SpeechBackendChoice } from "./SpeechBackendChoice";

const TOTAL = 671_000_000;
const status = (patch: Partial<SpeechModelStatus>): SpeechModelStatus => ({
  model: "parakeet-v3",
  state: "absent",
  receivedBytes: 0,
  totalBytes: TOTAL,
  directory: "/models/parakeet-tdt-0.6b-v3-int8",
  error: null,
  ...patch,
});

const AVAILABLE = { available: true };
const UNAVAILABLE = { available: false };
let renderer: ReactTestRenderer;
afterEach(() => {
  act(() => renderer.unmount());
  vi.useRealTimers();
  host.refresh.mockClear();
  host.scopes.clear();
  host.status = null;
});

/** Speech to text as Settings composes it, over an in-memory config that a save patches. */
async function render(
  available: boolean,
  initial: Partial<LiveAgentConfig> = {},
  report: { readonly localSpeech?: boolean } | null = { localSpeech: true },
) {
  for (const name of ["download", "cancel", "verify", "remove"])
    host.commands[name] = vi.fn(async () => ({ _tag: "Success", value: host.status }));
  const save = vi.fn(async (_patch: LiveAgentConfigPatch) => true);
  function Page() {
    const [config, setConfig] = useState<LiveAgentConfig>({
      ...LIVE_AGENT_DEFAULT_CONFIG,
      ...initial,
    });
    return (
      <WithLocalSpeech helper={helperRunsLocalSpeech(report, config)}>
        {(local) => (
          <SpeechBackendChoice
            config={config}
            busy={false}
            cloud={false}
            live={false}
            plan={false}
            save={async (patch) => {
              await save(patch);
              setConfig((current) => ({ ...current, ...patch }));
              return true;
            }}
            extra={local ? [localSpeechOption(local, config, tx)] : []}
          />
        )}
      </WithLocalSpeech>
    );
  }
  await act(async () => {
    renderer = create(
      <LocalSpeechSeam.Provider value={available ? AVAILABLE : UNAVAILABLE}>
        <Page />
      </LocalSpeechSeam.Provider>,
    );
  });
  return save;
}

const text = () => JSON.stringify(renderer.toJSON());
const hosts = (match: (node: ReactTestInstance) => boolean) =>
  renderer.root.findAll((node) => typeof node.type === "string" && match(node));
const buttons = (label: string) =>
  hosts((node) => node.type === "button" && node.children.includes(label));
const choose = (value: string) =>
  act(async () =>
    hosts((node) => node.props.role === "radiogroup")[0]!.props["data-change"](value),
  );

describe("local speech model in Speech to text", () => {
  it("offers Download only with maintenance access, and one click starts one download", async () => {
    host.status = status({});
    host.scopes.add("filesystem:read");
    await render(true);
    expect(text()).toContain("On this Mac (local model)");
    expect(buttons("Download")).toHaveLength(0);
    expect(text()).toContain("Your access to this Mac does not include downloading the model.");
    act(() => renderer.unmount());

    host.scopes.add("environment:maintain");
    await render(true);
    expect(text()).toContain("Needs a one-time 671 MB download.");
    expect(host.commands.download).not.toHaveBeenCalled();
    await act(async () => buttons("Download")[0]!.props.onClick());
    expect(host.commands.download).toHaveBeenCalledExactlyOnceWith({
      environmentId: "env-mac",
      input: {},
    });
  });

  it("keeps the local option unselectable until the model is ready, reading progress meanwhile", async () => {
    vi.useFakeTimers();
    host.scopes.add("filesystem:read").add("environment:maintain");
    host.status = status({ state: "downloading", receivedBytes: TOTAL / 2 });
    let save = await render(true);
    act(() => vi.advanceTimersByTime(1_000));
    expect(host.refresh).toHaveBeenCalledTimes(2);
    const radio = () => hosts((node) => node.props["data-radio"] === "parakeet-v3")[0]!;
    expect(radio().props["data-disabled"]).toBe(true);
    expect(text()).toContain("50% of 671 MB");
    await choose("parakeet-v3");
    expect(save).not.toHaveBeenCalled();
    act(() => renderer.unmount());

    host.status = status({ state: "ready", receivedBytes: TOTAL });
    save = await render(true);
    host.refresh.mockClear();
    act(() => vi.advanceTimersByTime(1_000));
    expect(host.refresh).not.toHaveBeenCalled();
    expect(radio().props["data-disabled"]).toBe(false);
    await choose("parakeet-v3");
    expect(save).toHaveBeenCalledExactlyOnceWith({ speechBackend: "parakeet-v3" });
  });

  it("shows a failed download's own message, never a connection guess", async () => {
    const message =
      "This model is no longer published where the app expects it. Update Persi to download it.";
    host.scopes.add("filesystem:read").add("environment:maintain");
    host.status = status({ state: "failed", error: { code: "not_published", message } });
    await render(true);
    expect(text()).toContain(message);
    expect(text()).not.toMatch(/connection/i);
    expect(buttons("Try again")).toHaveLength(1);
  });

  it("calls a saved local choice missing only when the host says so", async () => {
    const shown = () => hosts((node) => node.props.role === "radiogroup")[0]!.props["data-value"];
    const MISSING = "The local speech model is missing.";
    host.scopes.add("filesystem:read");
    host.status = status({});
    await render(true, { speechBackend: "parakeet-v3" });
    expect(text()).toContain(MISSING);
    expect(shown()).toBe("apple");
    act(() => renderer.unmount());

    // Without filesystem:read the status is never read: unknown, not missing.
    host.scopes.clear();
    await render(true, { speechBackend: "parakeet-v3" });
    expect(text()).not.toContain(MISSING);
    expect(shown()).toBe("parakeet-v3");
  });

  it("offers the local model only when the installed app's helper can run it", async () => {
    host.scopes.add("filesystem:read").add("environment:maintain");
    host.status = status({ state: "ready", receivedBytes: TOTAL });
    // An older app, or a helper built without the engine, leaves the field out.
    for (const [saved, report, offered] of [
      ["apple", {}, false],
      ["apple", null, false],
      ["parakeet-v3", {}, false],
      // Not read yet: a saved choice is not shown as another one.
      ["parakeet-v3", null, true],
    ] as const) {
      await render(true, { speechBackend: saved }, report);
      expect(text().includes("local model"), `${saved} ${JSON.stringify(report)}`).toBe(offered);
      act(() => renderer.unmount());
    }
    await render(true);
  });

  it("marks one on-device choice as the host recommends, first and with its reason", async () => {
    host.scopes.add("filesystem:read").add("environment:maintain");
    const radios = () =>
      hosts((node) => typeof node.props["data-radio"] === "string").map(
        (node) => node.props["data-radio"] as string,
      );
    const marked = () =>
      hosts((node) => node.type === "label")
        .filter((node) => node.findAllByProps({ "data-mark": "recommended" }).length > 0)
        .map((node) => node.findByProps({ "data-slot": "radio" }).props["data-radio"] as string);
    for (const [recommendation, order, why] of [
      ["local", ["parakeet-v3", "apple"], "fewer word errors than Apple speech"],
      ["low_memory", ["apple", "parakeet-v3"], "at least 16 GB of memory"],
      ["language", ["apple", "parakeet-v3"], "does not know this Mac's language"],
      // An older host does not say.
      [undefined, ["apple", "parakeet-v3"], "It needs no download."],
    ] as const) {
      host.status = status(recommendation ? { recommendation } : {});
      const save = await render(true);
      expect(radios(), recommendation).toEqual(order);
      expect(marked(), recommendation).toEqual([order[0]]);
      expect(text()).toContain(why);
      // A recommendation changes nothing by itself.
      expect(save).not.toHaveBeenCalled();
      expect(host.commands.download).not.toHaveBeenCalled();
      act(() => renderer.unmount());
    }

    // Setup's list says the same, and a saved cloud choice stays the one in use.
    host.status = status({ recommendation: "local" });
    const save = vi.fn();
    await act(async () => {
      renderer = create(
        <LocalSpeechSeam.Provider value={AVAILABLE}>
          <WithLocalSpeech>
            {(local) => (
              <JarvisSpeechSetup
                config={{ ...LIVE_AGENT_DEFAULT_CONFIG, speechBackend: "openai-realtime" }}
                local={local}
                busy={false}
                live={false}
                planVoice={false}
                save={save}
              />
            )}
          </WithLocalSpeech>
        </LocalSpeechSeam.Provider>,
      );
    });
    const rows = hosts((node) => typeof node.props["data-speech-model"] === "string");
    expect(rows.map((row) => [row.props["data-speech-model"], row.props["data-state"]])).toEqual([
      ["parakeet-v3", "available"],
      ["apple-on-device", "ready"],
      ["openai-realtime", "in-use"],
    ]);
    expect(rows[0]!.findAllByProps({ "data-mark": "recommended" })).toHaveLength(1);
    expect(hosts((node) => node.props["data-mark"] === "recommended")).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();
  });

  it("adds nothing to Speech to text when local speech is not available", async () => {
    host.scopes.add("filesystem:read").add("environment:maintain");
    host.status = status({});
    await render(false);
    expect(text()).toContain("On this Mac");
    expect(text()).not.toMatch(/Parakeet|local model|Download/);
    expect(hosts((node) => node.props.role === "radiogroup")).toHaveLength(0);
  });
});
