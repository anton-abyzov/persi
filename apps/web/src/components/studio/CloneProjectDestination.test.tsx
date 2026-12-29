// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { CloneProjectDestination } from "./CloneProjectDestination";

let root: Root;
let container: HTMLDivElement;
const onClone = vi.fn();
type Props = Parameters<typeof CloneProjectDestination>[0];
const render = (props: Partial<Props> = {}) =>
  act(() =>
    root.render(
      <CloneProjectDestination
        machine="M4"
        path="/p/repo"
        picker={null}
        busy={false}
        allowed
        onClone={onClone}
        {...props}
      />,
    ),
  );
const button = () => container.querySelector("button")!;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  onClone.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("clones into the chosen folder on a machine that allows it", () => {
  render();
  expect(button().textContent).toBe("Clone repository");
  expect(button().disabled).toBe(false);
  act(() => button().click());
  expect(onClone).toHaveBeenCalledOnce();
});

it.each<[string, Partial<Props>]>([
  ["no folder is chosen", { path: null }],
  ["the machine does not allow it", { allowed: false }],
  ["a clone is already running", { busy: true }],
])("does not clone while %s", (_reason, props) => {
  render(props);
  expect(button().disabled).toBe(true);
  act(() => button().click());
  expect(onClone).not.toHaveBeenCalled();
});
