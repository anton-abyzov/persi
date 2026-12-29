import { RegistryContext } from "@effect/atom-react";
import { act, useContext, type ReactNode } from "react";
import { create } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";

const cloud = vi.hoisted(() => ({ configured: false }));
const registries = vi.hoisted(() => new Map<string, unknown>());
const rendered = vi.hoisted(() => ({ current: null as ReactNode }));
function ReadsRegistry({ as }: { readonly as: string }) {
  registries.set(as, useContext(RegistryContext));
  return null;
}

vi.mock("./index.css", () => ({}));
vi.mock("./providerAuthDelivery", () => ({ prepareProviderAuthDelivery: () => {} }));
vi.mock("./cloud/publicConfig", () => ({ hasCloudPublicConfig: () => cloud.configured }));
vi.mock("./router", () => ({ getRouter: () => ({ load: async () => {} }) }));
vi.mock("./AppRoot", () => ({ AppRoot: () => <ReadsRegistry as="app" /> }));
vi.mock("./components/clerk/BrowserManagedAuthShell", () => ({
  default: ({ children }: { readonly children: ReactNode }) => (
    <>
      <ReadsRegistry as="sign-in" />
      {children}
    </>
  ),
}));
vi.mock("./components/clerk/ConnectSidebarAccountMenu", () => ({}));
vi.mock("./lib/windowControlsOverlay", () => ({
  syncDocumentElectronPlatformClasses: () => {},
  syncDocumentWindowControlsOverlayClass: () => {},
}));
vi.mock("./lib/renderErrorDiagnostics", () => ({
  raiseErrorStackTraceLimit: () => {},
  recordRenderErrorComponentStack: () => {},
}));
vi.mock("@tanstack/react-router", () => ({
  createBrowserHistory: () => ({}),
  createHashHistory: () => ({}),
}));
vi.mock("react-dom/client", () => ({
  default: {
    createRoot: () => ({
      render: (tree: ReactNode) => {
        rendered.current = tree;
      },
    }),
  },
}));

// Boots main in a fresh page that shares the tab's sessionStorage, as a reload does.
async function bootThenFailLazyChunk(sessionStorage: Map<string, string>) {
  vi.resetModules();
  const reload = vi.fn().mockName("location.reload");
  const page = Object.assign(new EventTarget(), {
    sessionStorage: {
      getItem: (key: string) => sessionStorage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        sessionStorage.set(key, value);
      },
      removeItem: (key: string) => {
        sessionStorage.delete(key);
      },
    },
    location: { reload },
    reportError: () => {},
  });
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", { getElementById: () => ({}), documentElement: { dataset: {} } });
  try {
    const { startup } = await import("./main");
    await startup;
    page.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
    return reload;
  } finally {
    vi.unstubAllGlobals();
  }
}

it("reloads only once when a lazy chunk fails after every boot", async () => {
  const sessionStorage = new Map<string, string>();

  expect(await bootThenFailLazyChunk(sessionStorage)).toHaveBeenCalledTimes(1);
  expect(await bootThenFailLazyChunk(sessionStorage)).not.toHaveBeenCalled();
  expect(await bootThenFailLazyChunk(sessionStorage)).not.toHaveBeenCalled();
});

// The sign-in shell keeps routes to the same machines the app shows. Outside the
// app's registry it opened a second connection to every one of them.
it("runs the sign-in shell in the app's registry", async () => {
  cloud.configured = true;
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test");
  try {
    await bootThenFailLazyChunk(new Map());
    act(() => void create(<>{rendered.current}</>));
    const { appAtomRegistry } = await import("./rpc/atomRegistry");
    expect(registries.get("app")).toBe(appAtomRegistry);
    expect(registries.get("sign-in")).toBe(appAtomRegistry);
  } finally {
    vi.unstubAllEnvs();
    cloud.configured = false;
  }
});
