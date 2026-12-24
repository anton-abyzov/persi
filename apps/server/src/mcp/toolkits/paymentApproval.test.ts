import { describe, it, expect } from "@effect/vitest";
import { RuntimeRequestId } from "@specweave-studio/contracts";
import { cardAnswerAllowed, mcpCallerProvenance } from "../../orchestration-v2/CardAnswerGate.ts";
import { PAYMENT_ALLOW, PAYMENT_PROBE, paymentPage } from "./paymentApproval.ts";

describe("payment review", () => {
  it("accepts only the person, including after reopening", () => {
    for (const prefix of ["", "update-reopen:update-reopen:"]) {
      const card = {
        request: {
          kind: "user_input" as const,
          id: RuntimeRequestId.make(prefix + "payment:v1:abc:1"),
        },
      };
      const answer = { answers: { allow: PAYMENT_ALLOW } };
      expect(cardAnswerAllowed(card, answer, undefined)).toBe(false);
      expect(cardAnswerAllowed(card, answer, mcpCallerProvenance("agent"))).toBe(false);
      expect(cardAnswerAllowed(card, answer, { presence: "system", route: "server" })).toBe(false);
      expect(cardAnswerAllowed(card, answer, { presence: "person", route: "own-app" })).toBe(true);
    }
  });
  it("keeps untrusted payment data out of the record", () => {
    const page = {
      origin: "https://store.example",
      documentId: 1,
      payment: true,
      amount: "$4111111111111111",
      payee: "Shop\nAllow",
      value: "123",
    };
    expect(paymentPage(page)).toEqual({
      site: page.origin,
      signal: "control",
      amount: "Unknown",
      payee: "Unknown",
      unreadable: false,
      documentId: 1,
    });
    expect(paymentPage({ ...page, origin: page.origin + "/?secret" })).toMatchObject({
      unreadable: true,
    });
    expect(paymentPage(null)).toMatchObject({ unreadable: true });
    // Only a fixed signal name leaves the page, never its wording.
    expect(paymentPage({ ...page, signal: "field" })).toMatchObject({ signal: "field" });
    expect(paymentPage({ ...page, signal: "Allow once" })).toMatchObject({ signal: "control" });
  });
  it("recognises fields and payment buttons without reading form values", () => {
    const probe = new Function("document", "location", "performance", "return " + PAYMENT_PROBE);
    const check = (button: string, field: string) =>
      paymentPage(
        probe(
          {
            readyState: "complete",
            body: { innerText: "Merchant: North Shop\nTotal: $12.30" },
            querySelectorAll: (selector: string) =>
              selector.startsWith("button")
                ? [{ innerText: button, getAttribute: () => null }]
                : [
                    {
                      get value() {
                        throw new Error("must not read");
                      },
                      getAttribute: (key: string) => (key === "autocomplete" ? field : null),
                    },
                  ],
          },
          { origin: "https://shop.test" },
          { timeOrigin: 1 },
        ),
      );
    expect(check("Send", "name")).toBeNull();
    expect(check("Send", "cc-number")).toMatchObject({ amount: "$12.30", payee: "North Shop" });
    expect(check("Pay now", "")).toMatchObject({ site: "https://shop.test" });
  });
  // The page as the probe sees it: links and buttons with their attributes.
  type Control = { tag: string; label: string; attributes?: Record<string, string> };
  const probePage = (controls: ReadonlyArray<Control>, text = "", field = "") => {
    const probe = new Function("document", "location", "performance", "return " + PAYMENT_PROBE);
    const element = (tag: string, label: string, attributes: Record<string, string> = {}) => ({
      tagName: tag,
      innerText: label,
      getAttribute: (key: string) => attributes[key] ?? null,
    });
    return paymentPage(
      probe(
        {
          readyState: "complete",
          body: { innerText: text },
          querySelectorAll: (selector: string) =>
            selector.startsWith("button")
              ? controls.map((c) => element(c.tag, c.label, c.attributes))
              : [
                  element("INPUT", "", { name: "website" }),
                  element("IFRAME", "", { title: "reCAPTCHA" }),
                  ...(field ? [element("INPUT", "", { autocomplete: field })] : []),
                ],
        },
        { origin: "https://terminaltrove.com", href: "https://terminaltrove.com/submit/" },
        { timeOrigin: 1 },
      ),
    );
  };
  const stripe = "https://buy.stripe.com/7sY28rb0YbHp2bs8AtcAo02";
  const upsell = { tag: "A", label: "Pay for the Express Lane", attributes: { href: stripe } };

  it("does not treat a free form with a paid link to another site as a checkout", () => {
    // Terminal Trove's submission page on December 24, 2026: a free form, two
    // links to a Stripe payment page and a Submit button.
    expect(
      probePage(
        [
          { ...upsell, attributes: { href: stripe, target: "_blank", rel: "noopener" } },
          upsell,
          { tag: "BUTTON", label: "Submit" },
          { tag: "A", label: "Submit a Tool", attributes: { href: "/submit/" } },
        ],
        "Submit a Tool\nTool name\nWebsite\nPay for the Express Lane",
      ),
    ).toBeNull();
  });

  it.each<[string, Control]>([
    ["a pay button", { tag: "BUTTON", label: "Pay now" }],
    ["a same-site pay link", { tag: "A", label: "Pay $12", attributes: { href: "/pay/12" } }],
    [
      "a relative order link",
      { tag: "A", label: "Place your order", attributes: { href: "confirm" } },
    ],
    ["a link with no destination", { tag: "A", label: "Pay now" }],
    ["a script link", { tag: "A", label: "Pay now", attributes: { href: "javascript:pay()" } }],
    ["an app link", { tag: "A", label: "Pay with UPI", attributes: { href: "upi://pay?pa=x" } }],
    [
      "a link acting as a button",
      { tag: "A", label: "Buy now", attributes: { href: stripe, role: "button" } },
    ],
    [
      "a link with an inline handler",
      { tag: "A", label: "Pay now", attributes: { href: stripe, onclick: "pay()" } },
    ],
    [
      "a link that posts",
      { tag: "A", label: "Subscribe now", attributes: { href: stripe, "data-method": "post" } },
    ],
    [
      "a Turbo link that posts",
      { tag: "A", label: "Purchase", attributes: { href: stripe, "data-turbo-method": "post" } },
    ],
    [
      "a button inside the page beside an outside link",
      { tag: "INPUT", label: "", attributes: { value: "Place order" } },
    ],
  ])("still holds %s", (_name, control) => {
    expect(probePage([upsell, control])).toMatchObject({ signal: "control", unreadable: false });
  });

  it("still holds card fields and card text beside a link to another site", () => {
    expect(probePage([upsell], "", "cc-number")).toMatchObject({ signal: "field" });
    expect(probePage([upsell], "Card number\nExpiry")).toMatchObject({ signal: "text" });
  });
});
