import { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import { act, type ComponentProps, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";

const mint = vi.hoisted(() => vi.fn());
const assets = vi.hoisted(() => ({
  state: { _tag: "Failure" } as { _tag: "Failure" } | { _tag: "Success"; url: string },
  refresh: vi.fn(),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
// The overlay viewer, reduced to what it was asked to open.
vi.mock("./chat/ThreadArtifacts", () => ({
  MessageFileViewer: (props: { target: { filePath: string } }) => (
    <div data-file-viewer={props.target.filePath} />
  ),
}));
vi.mock("../hooks/useTheme", () => ({ useTheme: () => ({ resolvedTheme: "dark" }) }));
vi.mock("../hooks/useSettings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/useSettings")>();
  const settings = actual.getClientSettings();
  return {
    ...actual,
    useClientSettings: (select: (value: typeof settings) => unknown) => select(settings),
  };
});
vi.mock("./ui/tooltip", async () => {
  const { cloneElement, isValidElement } = await import("react");
  return {
    Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
    TooltipTrigger({
      render,
      children,
    }: ComponentProps<typeof import("./ui/tooltip").TooltipTrigger>) {
      if (!isValidElement(render)) return <>{children}</>;
      return children === undefined ? render : cloneElement(render, undefined, children);
    },
    TooltipPopup: () => null,
  };
});
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => mint }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/session")>()),
  readEnvironmentScope: () => false,
  useEnvironmentScope: () => false,
  usePreparedConnection: () => ({ _tag: "Some", value: { httpBaseUrl: "https://host.test" } }),
}));
vi.mock("../state/entities", () => ({
  readEnvironmentSupportsServerBrowser: () => false,
  readThreadShell: () => null,
  useProjects: () => [],
  useServerConfigs: () => new Map(),
}));
vi.mock("../remoteOpen", () => ({
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }),
}));
vi.mock("../editorPreferences", () => ({
  useOpenInPreferredEditor: () => vi.fn(),
  usePreferredEditor: () => [null, vi.fn()],
}));
vi.mock("~/lib/openPullRequestLink", () => ({
  findProjectForChangeRequest: () => undefined,
  matchesLinkedPullRequestUrl: () => false,
  parseChangeRequestUrl: () => null,
  useOpenChangeRequestLink: () => vi.fn(),
}));

// The media menu reads live state the test has no use for.
vi.mock("./media/MediaActions", () => ({
  MediaActions: (props: { children: ReactNode }) => <>{props.children}</>,
}));
vi.mock("../assets/assetUrls", () => ({
  isTransientAssetFailure: () => false,
  resolveAssetUrl: (base: string, relative: string) => new URL(relative, base).href,
  useAssetUrlRefresh: () => assets.refresh,
  useAssetUrlState: () => assets.state,
  useAssetUrls: () => [],
}));

import { ChatMarkdownAssetImage } from "./ChatMarkdown";

const retryButtons = (renderer: ReactTestRenderer) =>
  renderer.root.findAll((node) => node.props["data-image-retry"] !== undefined);

it("offers Try again on an image that could not load, and shows it once a new URL arrives", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  assets.state = { _tag: "Failure" };
  assets.refresh.mockImplementation(async () => {
    assets.state = { _tag: "Success", url: "https://host.test/api/assets/shot.png" };
    return assets.state.url;
  });
  const props = {
    environmentId: EnvironmentId.make("media-environment"),
    resource: {
      _tag: "media-file" as const,
      threadId: ThreadId.make("media-thread"),
      path: "/tmp/example/shot.png",
    },
    alt: "Release notes",
  };
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(<ChatMarkdownAssetImage {...props} />);
    });
    expect(renderer!.root.findAllByType("img")).toHaveLength(0);
    const [retry] = retryButtons(renderer!);
    expect(retry).toBeDefined();
    await act(async () => {
      retry!.props.onClick({ preventDefault: vi.fn(), stopPropagation: vi.fn() });
    });
    expect(assets.refresh).toHaveBeenCalledTimes(1);
    await act(async () => {
      renderer!.update(<ChatMarkdownAssetImage {...props} standalone />);
    });
    expect(renderer!.root.findAllByType("img").map((node) => node.props.src)).toEqual([
      "https://host.test/api/assets/shot.png",
    ]);
    expect(retryButtons(renderer!)).toHaveLength(0);
  } finally {
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});
