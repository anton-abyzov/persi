import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@specweave-studio/contracts";
import { ChromeConnectCard } from "./ChromeConnectCard";

vi.mock("../../state/environments", () => ({ useEnvironment: () => ({ label: "M4 Max" }) }));
vi.mock("../../studio/projectWorkspace", () => ({ projectWorkspace: {} }));
vi.mock("../../browser/externalBrowsers", () => ({ clearClipboardIfText: () => undefined }));
vi.mock("@tanstack/react-router", () => ({
  Link: (props: { to: string }) => <a href={props.to} />,
}));

afterEach(() => vi.unstubAllGlobals());

it("says which profiles agents may use and links to the thread machine's Chrome settings", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("m4");
  let renderer!: ReactTestRenderer;
  await act(() => {
    renderer = create(<ChromeConnectCard environmentId={environmentId} />);
  });
  expect(JSON.stringify(renderer.toJSON())).toContain(
    "Agents use only the Chrome profiles you pair, and only while they are paired.",
  );
  const link = renderer.root.findAll((node) => node.props.to === "/settings/chrome")[0]!;
  expect(link.props.search).toEqual({ machine: environmentId });
  await act(() => renderer.unmount());
});
