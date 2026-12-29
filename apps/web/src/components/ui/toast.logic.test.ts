import type { ScopedThreadRef } from "@specweave-studio/contracts";
import { assert, describe, expect, it } from "vite-plus/test";
import {
  buildVisibleToastLayout,
  hasVisibleToastAction,
  machineToastProps,
  shouldHideCollapsedToastContent,
  shouldRenderThreadScopedToast,
  toastPositionBesideSheet,
  toastRoomOverNav,
} from "./toast.logic";

describe("hasVisibleToastAction", () => {
  it("treats a labeled action as visible", () => {
    assert.equal(hasVisibleToastAction({ children: "Update" }), true);
  });

  it("hides an explicit empty action used to clear a previous CTA", () => {
    assert.equal(hasVisibleToastAction({ children: null }), false);
    assert.equal(hasVisibleToastAction({ children: "" }), false);
    assert.equal(hasVisibleToastAction(undefined), false);
  });
});

describe("toastPositionBesideSheet", () => {
  it("leaves every position alone without a sheet's nav column", () => {
    for (const position of ["top-right", "top-center", "bottom-right"] as const)
      assert.equal(toastPositionBesideSheet(position, false), position);
  });

  it("moves to the corner clear of a sheet's header and card buttons", () => {
    assert.equal(toastPositionBesideSheet("top-right", true), "bottom-left");
    assert.equal(toastPositionBesideSheet("bottom-right", true), "bottom-left");
  });
});

describe("toastRoomOverNav", () => {
  it("asks for no room once every toast is gone or leaving", () => {
    assert.equal(toastRoomOverNav([]), null);
    assert.equal(toastRoomOverNav([{ height: 48, transitionStatus: "ending" }]), null);
  });

  it("holds the front toast and the edge of each one behind it", () => {
    assert.equal(toastRoomOverNav([{ height: 108 }]), "calc(108px + var(--spacing) * 8)");
    assert.equal(
      toastRoomOverNav([
        { height: 48, transitionStatus: "ending" },
        { height: 72 },
        { height: 24 },
      ]),
      "calc(72px + var(--spacing) * 11)",
    );
  });

  it("stops growing at the three toasts a pile shows", () => {
    const pile = (count: number) =>
      toastRoomOverNav(Array.from({ length: count }, () => ({ height: 72 })));
    assert.equal(pile(3), "calc(72px + var(--spacing) * 14)");
    assert.equal(pile(5), pile(3));
  });
});

describe("shouldHideCollapsedToastContent", () => {
  it("keeps the front-most toast readable in a visible stack", () => {
    assert.equal(shouldHideCollapsedToastContent(0, 3), false);
  });

  it("hides non-front toasts until the stack is expanded", () => {
    assert.equal(shouldHideCollapsedToastContent(1, 3), true);
  });
});

describe("buildVisibleToastLayout", () => {
  it("computes indices and offsets from the visible subset", () => {
    const visibleToasts = [
      { id: "a", height: 48 },
      { id: "b", height: 72 },
      { id: "c", height: 24 },
    ];

    const layout = buildVisibleToastLayout(visibleToasts);

    assert.equal(layout.frontmostHeight, 48);
    assert.deepEqual(
      layout.items.map(({ toast, visibleIndex, offsetY }) => ({
        id: toast.id,
        visibleIndex,
        offsetY,
      })),
      [
        { id: "a", visibleIndex: 0, offsetY: 0 },
        { id: "b", visibleIndex: 1, offsetY: 48 },
        { id: "c", visibleIndex: 2, offsetY: 120 },
      ],
    );
  });

  it("reflows live toasts forward when the front toast is dismissed", () => {
    const visibleToasts = [
      { id: "a", height: 48, transitionStatus: "ending" as const },
      { id: "b", height: 72 },
      { id: "c", height: 24 },
    ];

    const layout = buildVisibleToastLayout(visibleToasts);

    // frontmost height should be the first live toast, not the ending one
    assert.equal(layout.frontmostHeight, 72);
    assert.deepEqual(
      layout.items.map(({ toast, visibleIndex, offsetY }) => ({
        id: toast.id,
        visibleIndex,
        offsetY,
      })),
      [
        // Ending toast stays at its front slot; data-ending-style drives its exit
        { id: "a", visibleIndex: 0, offsetY: 0 },
        // Live toasts get fresh indices starting at 0 so they move up in sync
        { id: "b", visibleIndex: 0, offsetY: 0 },
        { id: "c", visibleIndex: 1, offsetY: 72 },
      ],
    );
  });

  it("keeps a non-front ending toast at its current slot so it exits straight", () => {
    const visibleToasts = [
      { id: "a", height: 48 },
      { id: "b", height: 72, transitionStatus: "ending" as const },
      { id: "c", height: 24 },
    ];

    const layout = buildVisibleToastLayout(visibleToasts);

    // front toast stays, so frontmost height is unchanged
    assert.equal(layout.frontmostHeight, 48);
    assert.deepEqual(
      layout.items.map(({ toast, visibleIndex, offsetY }) => ({
        id: toast.id,
        visibleIndex,
        offsetY,
      })),
      [
        // Front live toast — unaffected
        { id: "a", visibleIndex: 0, offsetY: 0 },
        // Ending toast keeps its pre-dismissal slot so its horizontal exit
        // originates from where the user saw it (not from Y=0).
        { id: "b", visibleIndex: 1, offsetY: 48 },
        // Live toast behind "b" slides forward into the vacated slot.
        { id: "c", visibleIndex: 1, offsetY: 48 },
      ],
    );
  });
});

describe("shouldRenderThreadScopedToast", () => {
  const activeThreadRef = {
    environmentId: "environment-a",
    threadId: "thread-1",
  } as ScopedThreadRef;

  it("renders a toast scoped to the active thread ref", () => {
    assert.equal(
      shouldRenderThreadScopedToast(
        {
          threadRef: activeThreadRef,
        },
        activeThreadRef,
      ),
      true,
    );
  });

  it("hides a scoped toast when the environment differs", () => {
    assert.equal(
      shouldRenderThreadScopedToast(
        {
          threadRef: {
            environmentId: "environment-b",
            threadId: "thread-1",
          } as ScopedThreadRef,
        },
        activeThreadRef,
      ),
      false,
    );
  });

  it("keeps legacy thread-id scoped toasts working", () => {
    assert.equal(
      shouldRenderThreadScopedToast(
        {
          threadId: "thread-1" as never,
        },
        activeThreadRef,
      ),
      true,
    );
  });
});

describe("machineToastProps (1436 AC-08, AC-09)", () => {
  it("marks a toast that names another machine with its colour", () => {
    expect(machineToastProps({ machineColor: "rose" })).toEqual({
      "data-machine-color": "rose",
      "data-machine-toast": "",
    });
  });

  it("leaves a toast for this machine plain", () => {
    expect(machineToastProps({})).toEqual({});
    expect(machineToastProps(undefined)).toEqual({});
  });
});
