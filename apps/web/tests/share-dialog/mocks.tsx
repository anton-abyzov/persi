// Stand-ins for the machine, Connect state and commands the Share files dialog reads (2080).
// The dialog, its link forms and the Web links switch are the app's own; only what they read
// and send is invented here. Nothing in this file talks to a server.
import type { SharePreview, ShareSelectionItem } from "@specweave-studio/contracts";
import { useSyncExternalStore, type ComponentProps, type ReactNode } from "react";

export const SCENES = [
  "links-off",
  "links-on",
  "not-linked",
  "signed-out",
  "no-access",
  "offline",
  "refused",
  "single-page",
  "preview-error",
  "excluded",
] as const;
export type Scene = (typeof SCENES)[number];
const asked = new URLSearchParams(location.search).get("scene") ?? SCENES[0];
if (!SCENES.some((name) => name === asked)) throw new Error(`Unknown scene: ${asked}`);
export const scene = asked as Scene;

export const ENVIRONMENT = "studio-host";
export const TITLE = "Release notes";

/** Every command the dialog sends, in order, for verify.mjs to read. */
type Call = { readonly name: string; readonly input: unknown };
const sent: Call[] = [];
(window as unknown as { shareDialogCalls: Call[] }).shareDialogCalls = sent;

// The machine's settings change when the Web links switch saves, as the real config does.
let settings = { shareWebLinks: scene === "links-on" || scene === "not-linked" };
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const machine = () => settings;

const page = "page-attachment";
const file = (path: string) => ({
  path,
  sourcePath: `docs/${path}`,
  type: "markdown" as const,
  size: 3700,
  scan: "checked" as const,
});
const excludedRows = Array.from({ length: 6 }, (_, index) => ({
  path: `drafts/draft-${index + 1}.md`,
  reason: "working-notes" as const,
  override: "allow" as const,
}));
function previewOf(input: {
  readonly items: readonly ShareSelectionItem[];
  readonly choices?: { readonly remove: readonly string[]; readonly addBack: readonly string[] };
}): SharePreview {
  const removed = input.choices?.remove ?? [];
  const pages = input.items.some((item) => item.kind === "html-render")
    ? [{ attachmentId: page, size: 50_000 }]
    : [];
  const files = input.items.some((item) => item.kind === "path")
    ? ["notes.md", "summary.md"].map(file).filter((entry) => !removed.includes(entry.sourcePath))
    : [];
  const left = ["notes.md", "summary.md"]
    .map(file)
    .filter((entry) => removed.includes(entry.sourcePath))
    .map((entry) => ({
      path: entry.path,
      reason: "removed" as const,
      override: "allow" as const,
    }));
  const generated = [
    ...pages.map(() => ({ path: "page-1.html", role: "view" as const, size: 50_000 })),
    { path: "index.html", role: "index" as const, size: 728 },
  ];
  return {
    digest: "a".repeat(64),
    base: "",
    conflict: null,
    pages,
    files,
    count: pages.length + files.length + 1,
    totalBytes: pages.length * 50_000 + files.length * 3700 + 728,
    generated,
    excluded: [...(scene === "excluded" ? excludedRows : []), ...left],
    findings: [],
    scan: {
      checked: pages.length + files.length,
      partlyChecked: 0,
      notCheckedBinary: 0,
      notCheckedBudget: 0,
    },
  } as unknown as SharePreview;
}

const success = (value: unknown) => ({ _tag: "Success", value });
const failure = (error: unknown) => ({ _tag: "Failure", error });
async function run(name: string, payload: { readonly input?: unknown }) {
  sent.push({ name, input: payload?.input });
  const input = payload?.input as never;
  if (name === "preview") {
    // Leaving a file out fails here, as a selection that grew too large does.
    const { choices } = input as { choices?: { remove: readonly string[] } };
    if (scene === "preview-error" && choices?.remove.length) return failure({ code: "too_large" });
    return success(previewOf(input));
  }
  if (name === "freeze") return success({ manifest: { id: "bundle-1", rootHash: "b".repeat(64) } });
  if (name === "updateSettings") {
    const patch = (input as { patch: { shareWebLinks?: boolean } }).patch;
    if (scene === "refused")
      return failure({ refusal: "Only a person using Persi can change Web links." });
    settings = { ...settings, ...patch };
    for (const listener of listeners) listener();
    return success(settings);
  }
  if (name === "share:grant") {
    const grant = input as { channel: string };
    return success({
      url: "https://files.example.test/s/0123456789abcdef0123456789abcdef.token/",
      ...(grant.channel === "private-link" ? { passcode: "amber-river-stone-42" } : {}),
    });
  }
  return success({});
}

// state/use-atom-command, studio/shareBundles, state/server, client-runtime/state/runtime
const named = () => new Proxy({}, { get: (_target, name) => String(name) });
export const shareBundles = named();
export const serverEnvironment = named();
export const createEnvironmentRpcCommand = (_runtime: unknown, options: { label: string }) =>
  options.label;
export const useAtomCommand = (command: string) => (payload: { input?: unknown }) =>
  run(command, payload);
export const squashAtomCommandFailure = (result: { readonly error?: unknown }) => result.error;
export const connectionAtomRuntime = {};

// state/environments
export const usePrimaryEnvironmentId = () => ENVIRONMENT;
export function useEnvironment() {
  const current = useSyncExternalStore(subscribe, machine);
  return {
    environmentId: ENVIRONMENT,
    label: "Studio host",
    relayManaged: scene === "signed-out",
    connection: { phase: scene === "offline" ? "disconnected" : "connected" },
    serverConfig: { settings: current },
  };
}

// state/session, state/presentation
const settingsWrite = "settings:write";
export const useEnvironmentScope = (_id: unknown, scope: string) =>
  scope !== settingsWrite || scene !== "no-access";
const prepared = { _tag: "Some", value: {} };
// A machine that went offline has no prepared connection either.
const none = { _tag: "None" };
export const usePreparedConnection = () => (scene === "offline" ? none : prepared);
export const readPreparedConnection = () => ({ httpBaseUrl: "https://files.example.test/base" });
export const useEnvironmentSessionState = () => ({ data: { authenticated: true } });
export const useEnvironmentPresentation = () => ({ isReady: true });

// state/entities
export const useProject = () => ({ workspaceSettings: { kind: "code" } });
export const useThreadShell = () => ({ projectId: "project" });

// cloud/primaryCloudLinkState, cloud/connectAccountState, @effect/atom-react
const cloud = {
  target: { environmentId: ENVIRONMENT },
  data: { linked: scene !== "not-linked", managedTunnelActive: scene !== "not-linked" },
  isPending: false,
};
export const usePrimaryCloudLinkState = () => cloud;
export const connectAccountStateAtom = {};
export const useAtomValue = () => (scene === "signed-out" ? "signed-out" : "signed-in");

// localApi, localEnvironment: a browser window, so the zip is a download.
export const ensureLocalApi = () => ({ dialogs: {} });
export const isLocalEnvironmentDisabled = () => true;

// The router: where a link or a navigation would go is written on the page.
type To = { readonly to?: string; readonly search?: { readonly machine?: string } };
const went = ({ to, search }: To) => {
  document.body.dataset.navigated = `${to ?? ""}?machine=${search?.machine ?? ""}`;
};
export const useNavigate = () => (target: To) => went(target);
export const Link = ({
  to,
  search,
  children,
  ...props
}: Omit<ComponentProps<"a">, "href"> & To & { readonly children?: ReactNode }) => (
  <a
    href="#"
    {...props}
    onClick={(event) => {
      event.preventDefault();
      went({ to, search });
    }}
  >
    {children}
  </a>
);

// Reads of screens the dialog never opens; the shared helpers import them all the same.
const nothing = () => null;
export const useThreadProjection = nothing;
export const useThreadVisibleTurnItems = nothing;
export const useAtomRefresh = () => () => {};
export const readEnvironmentScope = () => true;
export const awaitEnvironmentScope = async () => true;
