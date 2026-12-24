import vm from "node:vm";
import { describe, expect, it } from "vite-plus/test";

import { locateScript, SECRET_FOCUS_SCRIPT } from "./pageScripts.ts";

interface FakeElement {
  readonly tagName: string;
  readonly type?: string;
  readonly attrs?: Record<string, string>;
  readonly focusable?: boolean;
  readonly shadowRoot?: { activeElement: FakeElement | null };
  readonly delegatesFocusTo?: FakeElement;
  readonly contentDocument?: { activeElement: FakeElement | null } | null;
  readonly throwOnContentDocument?: boolean;
  selected?: boolean;
}

function runPageScript<T>(
  script: string,
  elements: Record<string, FakeElement>,
  initialActive: FakeElement | null = null,
): { result: T; activeElement: FakeElement | null } {
  let activeElement: FakeElement | null = initialActive;
  const wrap = (el: FakeElement): Record<string, unknown> => {
    const attrs = el.attrs ?? {};
    const node: Record<string, unknown> = {
      tagName: el.tagName.toUpperCase(),
      type: el.type ?? "",
      getAttribute: (name: string) => attrs[name] ?? null,
      scrollIntoView: () => undefined,
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 30 }),
      focus: () => {
        if (el.delegatesFocusTo !== undefined && el.shadowRoot !== undefined) {
          el.shadowRoot.activeElement = el.delegatesFocusTo;
          activeElement = el;
          return;
        }
        if (el.focusable !== false) {
          activeElement = el;
        }
      },
      select: () => {
        el.selected = true;
      },
    };
    if (el.shadowRoot !== undefined) {
      Object.defineProperty(node, "shadowRoot", {
        get: () => ({
          activeElement:
            el.shadowRoot?.activeElement != null ? wrap(el.shadowRoot.activeElement) : null,
        }),
      });
    }
    if (el.throwOnContentDocument === true) {
      Object.defineProperty(node, "contentDocument", {
        get: () => {
          throw new Error("SecurityError: Blocked a frame with origin");
        },
      });
    } else if (el.contentDocument !== undefined) {
      Object.defineProperty(node, "contentDocument", {
        get: () =>
          el.contentDocument === null
            ? null
            : {
                activeElement:
                  el.contentDocument.activeElement != null
                    ? wrap(el.contentDocument.activeElement)
                    : null,
              },
      });
    }
    return node;
  };

  const sandbox = {
    CSS: { escape: (value: string) => value },
    document: {
      querySelector: (selector: string) => {
        const found = elements[selector];
        return found === undefined ? null : wrap(found);
      },
      get activeElement() {
        return activeElement === null ? null : wrap(activeElement);
      },
      execCommand: () => true,
    },
  };
  const result = vm.runInNewContext(script, sandbox) as T;
  return { result, activeElement };
}

describe("pageScripts secret-field guards", () => {
  it("refuses chrome_type on body when a password input already holds focus", () => {
    const pw: FakeElement = { tagName: "INPUT", type: "password", focusable: true };
    const body: FakeElement = { tagName: "BODY", focusable: false };
    const { result } = runPageScript<{ found: boolean; secret?: boolean }>(
      locateScript({ selector: "body" }, { focus: true, clear: true, refuseSecret: true }),
      { body },
      pw,
    );
    expect(result).toEqual({ found: true, secret: true });
    expect(pw.selected).toBeUndefined();
  });

  it("refuses chrome_type on a custom element whose delegatesFocus shadow root wraps a password input", () => {
    const innerPw: FakeElement = { tagName: "INPUT", type: "password", focusable: true };
    const host: FakeElement = {
      tagName: "SECRET-BOX",
      focusable: true,
      shadowRoot: { activeElement: null },
      delegatesFocusTo: innerPw,
    };
    const { result } = runPageScript<{ found: boolean; secret?: boolean }>(
      locateScript({ selector: "secret-box" }, { focus: true, clear: true, refuseSecret: true }),
      { "secret-box": host },
    );
    expect(result).toEqual({ found: true, secret: true });
  });

  it("refuses SECRET_FOCUS_SCRIPT inside a same-origin iframe password field and allows ordinary iframe inputs", () => {
    const iframePw: FakeElement = {
      tagName: "IFRAME",
      contentDocument: { activeElement: { tagName: "INPUT", type: "password" } },
    };
    expect(runPageScript<boolean>(SECRET_FOCUS_SCRIPT, {}, iframePw).result).toBe(true);

    const iframeSearch: FakeElement = {
      tagName: "IFRAME",
      contentDocument: {
        activeElement: { tagName: "INPUT", type: "text", attrs: { name: "search" } },
      },
    };
    expect(runPageScript<boolean>(SECRET_FOCUS_SCRIPT, {}, iframeSearch).result).toBe(false);
  });

  it("fails closed when focus sits inside an unreadable cross-origin iframe", () => {
    const throwingFrame: FakeElement = { tagName: "IFRAME", throwOnContentDocument: true };
    expect(runPageScript<boolean>(SECRET_FOCUS_SCRIPT, {}, throwingFrame).result).toBe(true);

    const nullDocFrame: FakeElement = { tagName: "IFRAME", contentDocument: null };
    expect(runPageScript<boolean>(SECRET_FOCUS_SCRIPT, {}, nullDocFrame).result).toBe(true);
  });

  it("refuses unmarked OTP and revealed password inputs while allowing ordinary text inputs", () => {
    const otp: FakeElement = {
      tagName: "INPUT",
      type: "text",
      attrs: { name: "otp", inputmode: "numeric" },
    };
    const revealedPassword: FakeElement = {
      tagName: "INPUT",
      type: "text",
      attrs: { name: "password" },
    };
    const search: FakeElement = {
      tagName: "INPUT",
      type: "text",
      attrs: { name: "search", id: "query" },
    };
    const email: FakeElement = {
      tagName: "INPUT",
      type: "email",
      attrs: { name: "email" },
    };

    expect(
      runPageScript<{ found: boolean; secret?: boolean }>(
        locateScript({ selector: "#otp" }, { focus: true, refuseSecret: true }),
        { "#otp": otp },
      ).result,
    ).toEqual({ found: true, secret: true });
    expect(
      runPageScript<{ found: boolean; secret?: boolean }>(
        locateScript({ selector: "#pw" }, { focus: true, refuseSecret: true }),
        { "#pw": revealedPassword },
      ).result,
    ).toEqual({ found: true, secret: true });
    expect(
      runPageScript<{ found: boolean; secret?: boolean }>(
        locateScript({ selector: "#q" }, { focus: true, refuseSecret: true }),
        { "#q": search },
      ).result.secret,
    ).toBeUndefined();
    expect(
      runPageScript<{ found: boolean; secret?: boolean }>(
        locateScript({ selector: "#email" }, { focus: true, refuseSecret: true }),
        { "#email": email },
      ).result.secret,
    ).toBeUndefined();
  });
});
