import vm from "node:vm";
import { describe, expect, it } from "vite-plus/test";

import { locateScript, SECRET_FOCUS_SCRIPT } from "./pageScripts.ts";

interface FakeElement {
  readonly tagName: string;
  readonly type?: string;
  readonly attrs?: Record<string, string>;
  readonly labels?: ReadonlyArray<{ readonly textContent: string }>;
  readonly isContentEditable?: boolean;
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
      isContentEditable: el.isContentEditable === true,
      labels: el.labels ?? [],
      getAttribute: (name: string) => attrs[name] ?? null,
      hasAttribute: (name: string) => Object.prototype.hasOwnProperty.call(attrs, name),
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
      const contentDocument = el.contentDocument;
      Object.defineProperty(node, "contentDocument", {
        get: () =>
          contentDocument === null
            ? null
            : {
                activeElement:
                  contentDocument.activeElement != null
                    ? wrap(contentDocument.activeElement)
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
  const raw = vm.runInNewContext(script, sandbox);
  const result = (typeof raw === "object" && raw !== null ? { ...raw } : raw) as T;
  return { result, activeElement };
}

describe("pageScripts secret-field guards", () => {
  it("refuses chrome_type on body, button, checkbox, iframe, or closed shadow host while a password holds focus", () => {
    const pw: FakeElement = { tagName: "INPUT", type: "password", focusable: true };
    const body: FakeElement = { tagName: "BODY", focusable: false };
    const button: FakeElement = { tagName: "BUTTON", focusable: true };
    const checkbox: FakeElement = { tagName: "INPUT", type: "checkbox", focusable: true };
    const closedHost: FakeElement = { tagName: "CLOSED-PASS", focusable: true };

    for (const [selector, target] of [
      ["body", body],
      ["button", button],
      ["#agree", checkbox],
      ["closed-pass", closedHost],
    ] as const) {
      const { result } = runPageScript<{ found: boolean; secret?: string; notEditable?: boolean }>(
        locateScript({ selector }, { focus: true, clear: true, refuseSecret: true }),
        { [selector]: target },
        pw,
      );
      expect(result, selector).toEqual({ found: true, secret: "secret_field" });
    }
    expect(pw.selected).toBeUndefined();

    // Even with no prior password focused, a closed shadow host or button is not editable.
    expect(
      runPageScript<{ found: boolean; notEditable?: boolean }>(
        locateScript({ selector: "closed-pass" }, { focus: true, refuseSecret: true }),
        { "closed-pass": closedHost },
      ).result,
    ).toEqual({ found: true, notEditable: true });

    // Moving focus from a password field to an ordinary text input still works.
    const username: FakeElement = {
      tagName: "INPUT",
      type: "text",
      attrs: { name: "username" },
      focusable: true,
    };
    const moved = runPageScript<{ found: boolean; secret?: string; notEditable?: boolean }>(
      locateScript({ selector: "#user" }, { focus: true, clear: true, refuseSecret: true }),
      { "#user": username },
      pw,
    );
    expect(moved.result.secret).toBeUndefined();
    expect(moved.result.notEditable).toBeUndefined();
    expect(username.selected).toBe(true);
  });

  it("refuses chrome_type on an iframe holding a focused password input or cross-origin frame", () => {
    const iframePw: FakeElement = {
      tagName: "IFRAME",
      focusable: true,
      contentDocument: { activeElement: { tagName: "INPUT", type: "password" } },
    };
    expect(
      runPageScript<{ found: boolean; secret?: string }>(
        locateScript({ selector: "iframe" }, { focus: true, clear: true, refuseSecret: true }),
        { iframe: iframePw },
        iframePw,
      ).result,
    ).toEqual({ found: true, secret: "secret_field" });

    const crossOrigin: FakeElement = {
      tagName: "IFRAME",
      focusable: true,
      throwOnContentDocument: true,
    };
    expect(
      runPageScript<{ found: boolean; secret?: string }>(
        locateScript({ selector: "iframe" }, { focus: true, clear: true, refuseSecret: true }),
        { iframe: crossOrigin },
        crossOrigin,
      ).result,
    ).toEqual({ found: true, secret: "cross_origin_frame" });
  });

  it("refuses chrome_type on a custom element whose delegatesFocus shadow root wraps a password input", () => {
    const innerPw: FakeElement = { tagName: "INPUT", type: "password", focusable: true };
    const host: FakeElement = {
      tagName: "SECRET-BOX",
      focusable: true,
      shadowRoot: { activeElement: null },
      delegatesFocusTo: innerPw,
    };
    const { result } = runPageScript<{ found: boolean; secret?: string }>(
      locateScript({ selector: "secret-box" }, { focus: true, clear: true, refuseSecret: true }),
      { "secret-box": host },
    );
    expect(result).toEqual({ found: true, secret: "secret_field" });
  });

  it("refuses SECRET_FOCUS_SCRIPT inside a same-origin iframe password field and distinguishes cross-origin frames", () => {
    const iframePw: FakeElement = {
      tagName: "IFRAME",
      contentDocument: { activeElement: { tagName: "INPUT", type: "password" } },
    };
    expect(runPageScript<string | false>(SECRET_FOCUS_SCRIPT, {}, iframePw).result).toBe(
      "secret_field",
    );

    const iframeSearch: FakeElement = {
      tagName: "IFRAME",
      contentDocument: {
        activeElement: { tagName: "INPUT", type: "text", attrs: { name: "search" } },
      },
    };
    expect(runPageScript<string | false>(SECRET_FOCUS_SCRIPT, {}, iframeSearch).result).toBe(false);

    const throwingFrame: FakeElement = { tagName: "IFRAME", throwOnContentDocument: true };
    expect(runPageScript<string | false>(SECRET_FOCUS_SCRIPT, {}, throwingFrame).result).toBe(
      "cross_origin_frame",
    );

    const nullDocFrame: FakeElement = { tagName: "IFRAME", contentDocument: null };
    expect(runPageScript<string | false>(SECRET_FOCUS_SCRIPT, {}, nullDocFrame).result).toBe(
      "cross_origin_frame",
    );
  });

  it("catches camelCase, numbered, placeholder, and labelled password/OTP fields without false positives", () => {
    const secretTargets: Record<string, FakeElement> = {
      "#otp": { tagName: "INPUT", type: "text", attrs: { name: "otp", inputmode: "numeric" } },
      "#pw": { tagName: "INPUT", type: "text", attrs: { name: "password" } },
      "#newPw": { tagName: "INPUT", type: "text", attrs: { name: "newPassword" } },
      "#otpCode": { tagName: "INPUT", type: "text", attrs: { id: "otpCode" } },
      "#pw1": { tagName: "INPUT", type: "text", attrs: { name: "password1" } },
      "#pwd": { tagName: "INPUT", type: "text", attrs: { name: "pwd" } },
      "#pin": { tagName: "INPUT", type: "text", attrs: { name: "pin" } },
      "#placeholderPw": { tagName: "INPUT", type: "text", attrs: { placeholder: "Password" } },
      "#secCode": { tagName: "INPUT", type: "text", attrs: { "aria-label": "Security code" } },
      "#labelled": {
        tagName: "INPUT",
        type: "text",
        labels: [{ textContent: "Verification code" }],
      },
    };
    for (const [selector, el] of Object.entries(secretTargets)) {
      expect(
        runPageScript<{ found: boolean; secret?: string }>(
          locateScript({ selector }, { focus: true, refuseSecret: true }),
          { [selector]: el },
        ).result,
        selector,
      ).toEqual({ found: true, secret: "secret_field" });
    }

    const ordinaryTargets: Record<string, FakeElement> = {
      "#q": { tagName: "INPUT", type: "text", attrs: { name: "search", id: "query" } },
      "#email": { tagName: "INPUT", type: "email", attrs: { name: "email" } },
      "#resetEmail": {
        tagName: "INPUT",
        type: "text",
        attrs: { name: "password_reset_email" },
      },
      "#pwLen": {
        tagName: "INPUT",
        type: "number",
        attrs: { name: "password-length" },
      },
      "#helpSearch": {
        tagName: "INPUT",
        type: "text",
        attrs: { "aria-label": "Search password help articles" },
      },
    };
    for (const [selector, el] of Object.entries(ordinaryTargets)) {
      const res = runPageScript<{ found: boolean; secret?: string; notEditable?: boolean }>(
        locateScript({ selector }, { focus: true, refuseSecret: true }),
        { [selector]: el },
      ).result;
      expect(res.secret, selector).toBeUndefined();
      expect(res.notEditable, selector).toBeUndefined();
    }
  });
});
