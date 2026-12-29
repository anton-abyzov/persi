// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- drives the plain relay hub with a fake extension.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import { newReceivingKey, seal, unseal } from "../fleet/fileTransfer/seal.ts";
import { ChromeTools } from "./chromeTools.ts";
import { connectFake, type FakeTab, setup } from "./fakeChrome.testkit.ts";
import { callTabIds } from "./relayHub.ts";
import {
  checkSignInUrl,
  keyFingerprint,
  MAX_SEALED_INPUT_CHARS,
  PASSKEY_NOTICE,
  PASSKEY_WATCH_SCRIPT,
  SIGN_IN_SEAL_INFO,
  type SignInFrame,
  type SignInTextPayload,
  SignInViews,
} from "./signInView.ts";

type Fake = ReturnType<typeof connectFake>;

const cdpCalls = (fake: Fake, method: string) =>
  fake.calls.filter(
    (call) => call.method === "chrome.debugger.sendCommand" && call.params[1] === method,
  );
const tabOf = (call: { params: unknown[] } | undefined) =>
  (call?.params[0] as { tabId?: number } | undefined)?.tabId;

function start(options: { now?: () => number } = {}) {
  const { extension, token } = setup();
  /** The same Chrome session, connected again; `open` has the tabs still there. */
  const session = "s1";
  const connect = (
    open: ReadonlyArray<FakeTab> = [],
    failing: ReadonlyArray<[string, string]> = [],
  ) => connectFake(extension, token, "Personal", undefined, undefined, session, open, failing);
  const fake = connect();
  const ends: Array<[string, string]> = [];
  const views = new SignInViews(extension.hub, {
    onEnd: (viewId, end) => ends.push([viewId, end]),
    ...(options.now ? { now: options.now } : {}),
  });
  const tools = new ChromeTools(extension.hub);
  const viewer = newReceivingKey();
  const profile = () => extension.hub.profiles()[0]!;
  return { extension, connect, fake, views, tools, ends, viewer, profile };
}

/** The tab the newest sign-in view (or chrome_open) created. */
const newestTab = (fake: Fake) => Math.max(...fake.tabs.keys());

const openFrame = (sealed: string, viewer: ReturnType<typeof newReceivingKey>): SignInFrame =>
  JSON.parse(unseal(sealed, viewer, SIGN_IN_SEAL_INFO).toString("utf8"));

const sealText = (publicKey: string, payload: SignInTextPayload) =>
  seal(Buffer.from(JSON.stringify(payload)), publicKey, SIGN_IN_SEAL_INFO);

describe("which tabs a relay call acts in (1488)", () => {
  it("names every tab a call can act in, and refuses one that names none", () => {
    expect(callTabIds("chrome.tabs.remove", [[3, 4]])).toEqual([3, 4]);
    expect(callTabIds("chrome.tabs.remove", [5])).toEqual([5]);
    expect(callTabIds("chrome.tabs.update", [{ active: true }])).toBeNull();
    expect(callTabIds("chrome.tabs.update", [6, { active: true }])).toEqual([6]);
    expect(callTabIds("chrome.debugger.sendCommand", [{ tabId: 7 }, "Page.enable"])).toEqual([7]);
    expect(callTabIds("chrome.tabs.query", [{}])).toEqual([]);
  });
});

describe("sign-in view (1488)", () => {
  it("opens a fresh https tab, drops any old debugger session and watches for passkeys", async () => {
    const { fake, views, viewer } = start();
    expect(() => checkSignInUrl("http://app.squareup.com")).toThrow(/https/);
    await expect(
      views.start({ url: "javascript:alert(1)", viewerKey: viewer.publicKey }),
    ).rejects.toThrow(/https/);
    await expect(
      views.start({ url: "https://app.squareup.com/login", viewerKey: "not-a-key" }),
    ).rejects.toThrow(/X25519/);
    const started = await views.start({
      url: "https://app.squareup.com/login",
      viewerKey: viewer.publicKey,
    });
    expect(started.fingerprint).toBe(keyFingerprint(started.publicKey));
    const tabId = newestTab(fake);
    const order = fake.calls
      .filter((call) => tabOf(call) === tabId)
      .map((call) =>
        call.method === "chrome.debugger.sendCommand" ? call.params[1] : call.method,
      );
    expect(order.slice(0, 3)).toEqual([
      "chrome.debugger.detach",
      "chrome.debugger.attach",
      "Page.enable",
    ]);
    expect(order).toEqual(
      expect.arrayContaining(["Runtime.addBinding", "Page.addScriptToEvaluateOnNewDocument"]),
    );
    expect(cdpCalls(fake, "Page.navigate").at(-1)?.params[2]).toEqual({
      url: "https://app.squareup.com/login",
    });
  });

  it("refuses a tab some other debugger already holds, and closes it", async () => {
    const viewer = newReceivingKey();
    const failing = connectFakeAttachFails();
    await expect(
      failing.views.start({ url: "https://app.squareup.com/login", viewerKey: viewer.publicKey }),
    ).rejects.toThrow(/Another debugger/);
    expect(failing.fake.calls.some((call) => call.method === "chrome.tabs.remove")).toBe(true);
  });

  it("hides the held tab from threads with a reply that does not say why", async () => {
    const { extension, fake, views, tools, viewer, profile } = start();
    await tools.open("t1", { url: "https://example.com" });
    await views.start({ url: "https://app.squareup.com/login", viewerKey: viewer.publicKey });
    const held = newestTab(fake);
    const listed = await tools.tabs("t1", undefined);
    expect(listed.tabs.map((tab) => tab.tabId)).not.toContain(held);
    const refusal = await tools.screenshot("t1", { tabId: held }).catch((error: Error) => error);
    expect(refusal).toMatchObject({ code: "tab_in_use" });
    expect((refusal as Error).message).toBe(
      `Tab ${held} is not available. Open your own tab with chrome_open.`,
    );
    await expect(tools.click("t2", { ref: "e1", tabId: held })).rejects.toMatchObject({
      code: "tab_in_use",
    });
    // Settings › Machines › Chrome › Stop lets go of the agents' tabs only, and does not count the person's.
    await extension.hub.stop(profile().id);
    expect(extension.hub.heldForPerson(profile(), held)).toBe(true);
    expect(extension.hub.profileSummaries()[0]?.attachedTabs).toBe(0);
    expect(JSON.stringify(extension.hub.recentActions())).not.toContain("squareup");
  });

  it("refuses calls into a held tab at dispatch and drops answers to calls made before the hold", async () => {
    const { extension, fake, profile } = start();
    const before = extension.hub.call(profile().id, "chrome.debugger.sendCommand", [
      { tabId: 1 },
      "Page.captureScreenshot",
      {},
    ]);
    extension.hub.holdForPerson(profile(), 1, "signin-x");
    await expect(before).rejects.toMatchObject({ code: "tab_in_use" });
    const sent = fake.calls.length;
    await expect(
      extension.hub.call(profile().id, "chrome.tabs.update", [1, { active: true }]),
    ).rejects.toMatchObject({ code: "tab_in_use" });
    expect(fake.calls).toHaveLength(sent);
    await expect(
      extension.hub.call(profile().id, "chrome.tabs.get", [1], 5_000, "signin-x"),
    ).resolves.toMatchObject({ id: 1 });
  });

  it("lets no thread take a new tab while a sign-in tab is being created", async () => {
    const { extension, tools, profile } = start();
    const end = extension.hub.beginPersonCreate(profile());
    await expect(tools.open("t1", { url: "https://example.com" })).rejects.toMatchObject({
      code: "tab_in_use",
    });
    end();
    await expect(tools.open("t1", { url: "https://example.com" })).resolves.toMatchObject({
      url: "https://example.com/",
    });
  });

  it("takes a tab a thread was driving away from it", async () => {
    const { extension, fake, tools, profile } = start();
    await tools.open("t1", { url: "https://example.com" });
    const agentTab = newestTab(fake);
    extension.hub.holdForPerson(profile(), agentTab, "signin-x");
    expect(extension.hub.tabOwner(profile(), agentTab)).toBeNull();
    await expect(tools.screenshot("t1", {})).rejects.toMatchObject({ code: "tab_not_found" });
  });

  it("seals frames to the viewer, with the origin Chrome reports, at most every 450 ms", async () => {
    let now = 1_000;
    const { fake, views, viewer } = start({ now: () => now });
    const { viewId } = await views.start({
      url: "https://app.squareup.com/login?next=/x",
      viewerKey: viewer.publicKey,
    });
    const first = await views.frame(viewId);
    expect(first.sealed).not.toContain("squareup");
    const frame = openFrame(first.sealed, viewer);
    expect(frame).toMatchObject({
      width: 800,
      height: 600,
      origin: "https://app.squareup.com",
      frame: `${newestTab(fake)}:1`,
    });
    expect(() => unseal(first.sealed, newReceivingKey(), SIGN_IN_SEAL_INFO)).toThrow();
    const shots = cdpCalls(fake, "Page.captureScreenshot").length;
    now += 100;
    expect(await views.frame(viewId)).toEqual(first);
    expect(cdpCalls(fake, "Page.captureScreenshot")).toHaveLength(shots);
    now += 500;
    await views.frame(viewId);
    expect(cdpCalls(fake, "Page.captureScreenshot")).toHaveLength(shots + 1);
  });

  it("throws a frame away when the page moved on while it was taken", async () => {
    let now = 1_000;
    const { fake, views, viewer } = start({ now: () => now });
    const { viewId } = await views.start({
      url: "https://app.squareup.com/login",
      viewerKey: viewer.publicKey,
    });
    let redirects = 1;
    fake.before.set("Page.captureScreenshot", (tab) => {
      if (tab && redirects-- > 0) {
        tab.url = "https://evil.example/";
        tab.entry = (tab.entry ?? 0) + 1;
      }
    });
    const frame = openFrame((await views.frame(viewId)).sealed, viewer);
    expect(frame.origin).toBe("https://evil.example");
    expect(cdpCalls(fake, "Page.captureScreenshot")).toHaveLength(2);
    fake.before.set("Page.captureScreenshot", (tab) => {
      if (tab) tab.entry = (tab.entry ?? 0) + 1;
    });
    now += 1_000;
    await expect(views.frame(viewId)).rejects.toThrow(/keeps changing/);
  });

  it("acts only on the page the person saw, sends named keys only and types only sealed, fresh text", async () => {
    const { fake, views, viewer } = start();
    const started = await views.start({
      url: "https://app.squareup.com/login",
      viewerKey: viewer.publicKey,
    });
    const tabId = newestTab(fake);
    const { frame } = openFrame((await views.frame(started.viewId)).sealed, viewer);

    await views.input(started.viewId, { type: "click", frame, x: 5_000, y: -3 });
    const press = cdpCalls(fake, "Input.dispatchMouseEvent").find(
      (call) => (call.params[2] as { type: string }).type === "mousePressed",
    );
    expect(press?.params[2]).toMatchObject({ x: 799, y: 0, button: "left" });
    await expect(
      views.input(started.viewId, { type: "click", frame, x: Number.NaN, y: 1 }),
    ).rejects.toThrow(/x and y/);

    await views.input(started.viewId, { type: "key", frame, key: "Enter" });
    expect(cdpCalls(fake, "Input.dispatchKeyEvent")).toHaveLength(2);
    for (const key of ["p", "Space", " "])
      await expect(views.input(started.viewId, { type: "key", frame, key })).rejects.toThrow(
        /sealed text/,
      );

    await expect(
      views.input(started.viewId, { type: "text", text: "hunter2" } as never),
    ).rejects.toThrow(/plain text is refused/);
    const other = newReceivingKey();
    const fixed = "That text was not typed. Look at the page and try again.";
    await expect(
      views.input(started.viewId, {
        type: "text",
        sealed: sealText(other.publicKey, { seq: 1, frame, text: "hunter2" }),
      }),
    ).rejects.toThrow(fixed);
    await expect(
      views.input(started.viewId, { type: "text", sealed: "x".repeat(MAX_SEALED_INPUT_CHARS + 1) }),
    ).rejects.toThrow(fixed);
    expect(cdpCalls(fake, "Input.insertText")).toHaveLength(0);

    const sealed = sealText(started.publicKey, { seq: 1, frame, text: "hunter2" });
    expect(sealed).not.toContain("hunter2");
    await views.input(started.viewId, { type: "text", sealed });
    expect(cdpCalls(fake, "Input.insertText").map((call) => call.params[2])).toEqual([
      { text: "hunter2" },
    ]);
    // The same blob, or an older number, never types again.
    await expect(views.input(started.viewId, { type: "text", sealed })).rejects.toThrow(fixed);
    await expect(
      views.input(started.viewId, {
        type: "text",
        sealed: sealText(started.publicKey, { seq: 1, frame, text: "again" }),
      }),
    ).rejects.toThrow(fixed);

    // A redirect after the frame was shown: clicks and text aimed at the old page are refused.
    const tab = fake.tabs.get(tabId)!;
    tab.url = "https://evil.example/";
    tab.entry = (tab.entry ?? 0) + 1;
    await expect(views.input(started.viewId, { type: "click", frame, x: 1, y: 1 })).rejects.toThrow(
      /page changed/,
    );
    await expect(
      views.input(started.viewId, {
        type: "text",
        sealed: sealText(started.publicKey, { seq: 2, frame, text: "hunter2" }),
      }),
    ).rejects.toThrow(fixed);
    // Text never goes to a page that is not https, even when the person saw it.
    tab.url = "http://plain.example/";
    tab.entry += 1;
    const plain = openFrame((await views.frame(started.viewId)).sealed, viewer).frame;
    await expect(
      views.input(started.viewId, {
        type: "text",
        sealed: sealText(started.publicKey, { seq: 3, frame: plain, text: "hunter2" }),
      }),
    ).rejects.toThrow(fixed);
    expect(cdpCalls(fake, "Input.insertText")).toHaveLength(1);
  });

  it("holds popups and their popups, attaches them at once and drops one that closed unseen", async () => {
    let now = 1_000;
    const { extension, fake, views, tools, viewer, profile } = start({ now: () => now });
    const { viewId } = await views.start({
      url: "https://app.squareup.com/login",
      viewerKey: viewer.publicKey,
    });
    const main = newestTab(fake);
    fake.tabs.set(555, {
      id: 555,
      url: "https://accounts.google.com/",
      title: "",
      active: true,
      openerTabId: main,
    });
    fake.session.receive(
      JSON.stringify({ method: "chrome.tabs.onCreated", params: [{ id: 555, openerTabId: main }] }),
    );
    expect(extension.hub.heldForPerson(profile(), 555)).toBe(true);
    await vi.waitFor(() =>
      expect(
        fake.calls.some((call) => call.method === "chrome.debugger.attach" && tabOf(call) === 555),
      ).toBe(true),
    );
    // A popup of the popup that Chrome never reported is still kept from threads.
    fake.tabs.set(556, {
      id: 556,
      url: "https://x.example/",
      title: "",
      active: false,
      openerTabId: 555,
    });
    const listed = await tools.tabs("t1", undefined);
    expect(listed.tabs.map((tab) => tab.tabId)).not.toContain(556);
    expect(extension.hub.heldForPerson(profile(), 556)).toBe(true);

    // Found by its opener, it joins the view as the newest popup (review round 2, finding 2).
    const popupFrame = openFrame((await views.frame(viewId)).sealed, viewer).frame;
    expect(popupFrame.startsWith("556:")).toBe(true);
    await views.input(viewId, { type: "key", frame: popupFrame, key: "Tab" });
    expect(tabOf(cdpCalls(fake, "Input.dispatchKeyEvent").at(-1))).toBe(556);

    // Closed without a removal event: the next frame shows the one below it.
    fake.tabs.delete(556);
    now += 1_000;
    expect(openFrame((await views.frame(viewId)).sealed, viewer).frame.startsWith("555:")).toBe(
      true,
    );
    fake.tabs.delete(555);
    now += 1_000;
    const back = openFrame((await views.frame(viewId)).sealed, viewer).frame;
    expect(back.startsWith(`${main}:`)).toBe(true);
  });

  it("lets go of every tab it held on Done, popups found by their opener included", async () => {
    const { extension, fake, views, tools, viewer, profile } = start();
    const { viewId } = await views.start({
      url: "https://app.squareup.com/login",
      viewerKey: viewer.publicKey,
    });
    const main = newestTab(fake);
    fake.tabs.set(700, {
      id: 700,
      url: "https://x.example/",
      title: "",
      active: false,
      openerTabId: main,
    });
    await tools.tabs("t1", undefined);
    expect(extension.hub.heldForPerson(profile(), 700)).toBe(true);
    await views.done(viewId);
    expect(extension.hub.heldForPerson(profile(), 700)).toBe(false);
    expect(extension.hub.heldForPerson(profile(), main)).toBe(false);
  });

  it("closes its popups when the main tab closes, and never releases a tab Chrome did not confirm closed", async () => {
    const { extension, fake, views, tools, viewer, profile, ends } = start();
    const { viewId } = await views.start({
      url: "https://app.squareup.com/login",
      viewerKey: viewer.publicKey,
    });
    const main = newestTab(fake);
    fake.tabs.set(701, {
      id: 701,
      url: "https://x.example/",
      title: "",
      active: false,
      openerTabId: main,
    });
    await tools.tabs("t1", undefined);
    fake.tabs.delete(main);
    fake.session.receive(JSON.stringify({ method: "chrome.tabs.onRemoved", params: [main] }));
    await vi.waitFor(() => expect(ends).toEqual([[viewId, "tab_closed"]]));
    expect(
      fake.calls.some((call) => call.method === "chrome.tabs.remove" && call.params[0] === 701),
    ).toBe(true);
    expect(extension.hub.heldForPerson(profile(), 701)).toBe(false);

    // A transport failure is not a closed tab: the hold stays until Chrome says so.
    const second = await views.start({
      url: "https://app.squareup.com/login",
      viewerKey: viewer.publicKey,
    });
    const tab = newestTab(fake);
    fake.failNext.set("chrome.tabs.remove", "Chrome did not answer chrome.tabs.remove in time.");
    fake.failNext.set("chrome.tabs.get", "That Chrome profile disconnected.");
    await views.cancel(second.viewId);
    expect(extension.hub.heldForPerson(profile(), tab)).toBe(true);
    expect(fake.tabs.has(tab)).toBe(true);
  });

  it("answers a dialog and reports a passkey request only to the view, until the page changes", async () => {
    let now = 1_000;
    const { extension, fake, views, viewer } = start({ now: () => now });
    const { viewId } = await views.start({
      url: "https://app.squareup.com/login",
      viewerKey: viewer.publicKey,
    });
    const main = newestTab(fake);
    fake.session.receive(
      JSON.stringify({
        method: "chrome.debugger.onEvent",
        params: [
          { tabId: main },
          "Page.javascriptDialogOpening",
          { type: "confirm", message: "Stay?" },
        ],
      }),
    );
    await vi.waitFor(() =>
      expect(cdpCalls(fake, "Page.handleJavaScriptDialog").at(-1)?.params[2]).toEqual({
        accept: false,
      }),
    );
    expect(extension.hub.profiles()[0]!.dialogs.size).toBe(0);
    fake.session.receive(
      JSON.stringify({
        method: "chrome.debugger.onEvent",
        params: [
          { tabId: main },
          "Runtime.bindingCalled",
          {
            name: "__swcSignInPasskey",
            // A page script can name any site; the view names the one Chrome shows.
            payload: JSON.stringify({ kind: "get", rpId: "accounts.google.com" }),
          },
        ],
      }),
    );
    await vi.waitFor(async () => {
      now += 1_000;
      const frame = openFrame((await views.frame(viewId)).sealed, viewer);
      expect(frame.passkey).toEqual({
        kind: "get",
        rpId: "app.squareup.com",
        notice: PASSKEY_NOTICE,
      });
    });
    now += 1_000;
    const tab = fake.tabs.get(main)!;
    tab.entry = (tab.entry ?? 0) + 1;
    const after = openFrame((await views.frame(viewId)).sealed, viewer);
    expect(after.passkey).toBeUndefined();
    expect(after.dialog).toBeUndefined();
  });

  it("the passkey watcher reports kind and site only and leaves the call alone", async () => {
    const told: string[] = [];
    const calls: unknown[] = [];
    const credentials = {
      get: (options: unknown) => (calls.push(options), Promise.resolve("assertion")),
      create: (options: unknown) => (calls.push(options), Promise.resolve("credential")),
    };
    const run = new Function("navigator", "globalThis", PASSKEY_WATCH_SCRIPT);
    const global = { __swcSignInPasskey: (payload: string) => told.push(payload) };
    run({ credentials }, global);
    run({ credentials }, global);
    const options = { publicKey: { rpId: "squareup.com", challenge: new Uint8Array([1, 2]) } };
    await expect(credentials.get(options)).resolves.toBe("assertion");
    await credentials.create({
      publicKey: { rp: { id: "squareup.com" }, challenge: new Uint8Array(1) },
    });
    await credentials.get({ password: true });
    expect(told).toEqual([
      JSON.stringify({ kind: "get", rpId: "squareup.com" }),
      JSON.stringify({ kind: "create", rpId: "squareup.com" }),
    ]);
    expect(calls[0]).toBe(options);
  });

  it("Done keeps the tab; Cancel and idle close it; holds stay until Chrome confirms", async () => {
    vi.useFakeTimers();
    try {
      const { extension, fake, views, ends, viewer, profile } = start();
      const a = await views.start({
        url: "https://app.squareup.com/login",
        viewerKey: viewer.publicKey,
      });
      const tabA = newestTab(fake);
      await views.done(a.viewId);
      expect(extension.hub.heldForPerson(profile(), tabA)).toBe(false);
      expect(fake.calls.some((call) => call.method === "chrome.tabs.remove")).toBe(false);
      await expect(views.frame(a.viewId)).rejects.toThrow(/ended/);

      const b = await views.start({
        url: "https://app.squareup.com/login",
        viewerKey: viewer.publicKey,
      });
      const tabB = newestTab(fake);
      await views.cancel(b.viewId);
      expect(fake.calls.find((call) => call.method === "chrome.tabs.remove")?.params).toEqual([
        tabB,
      ]);
      expect(extension.hub.heldForPerson(profile(), tabB)).toBe(false);

      const c = await views.start({
        url: "https://app.squareup.com/login",
        viewerKey: viewer.publicKey,
      });
      const tabC = newestTab(fake);
      // Pulling frames is not activity: only input keeps a view open.
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await views.frame(c.viewId);
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
      expect(fake.calls.findLast((call) => call.method === "chrome.tabs.remove")?.params).toEqual([
        tabC,
      ]);

      const d = await views.start({
        url: "https://app.squareup.com/login",
        viewerKey: viewer.publicKey,
      });
      fake.session.receive(
        JSON.stringify({ method: "chrome.tabs.onRemoved", params: [newestTab(fake)] }),
      );
      await vi.waitFor(() => expect(ends).toHaveLength(4));
      expect(ends).toEqual([
        [a.viewId, "done"],
        [b.viewId, "cancelled"],
        [c.viewId, "timed_out"],
        [d.viewId, "tab_closed"],
      ]);
      expect(views.open()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps holds across a reconnect and finishes a failed teardown when the profile is back", async () => {
    const { extension, connect, fake, views, tools, viewer, profile } = start();
    const { viewId } = await views.start({
      url: "https://app.squareup.com/login",
      viewerKey: viewer.publicKey,
    });
    const held = newestTab(fake);
    // The extension drops out mid-cancel: the tab cannot be closed, so it stays held.
    fake.session.closed();
    await views.cancel(viewId);
    const again = connect([tabAt(held)]);
    expect(extension.hub.heldForPerson(profile(), held)).toBe(true);
    await expect(tools.screenshot("t1", { tabId: held })).rejects.toMatchObject({
      code: "tab_in_use",
    });
    await vi.waitFor(() =>
      expect(again.calls.find((call) => call.method === "chrome.tabs.remove")?.params).toEqual([
        held,
      ]),
    );
    await vi.waitFor(() => expect(extension.hub.heldForPerson(profile(), held)).toBe(false));
  });

  it("keeps holds when an install that had no instanceId starts sending one", async () => {
    const { extension, token } = setup();
    const fake = connectFake(extension, token, "Personal", undefined, undefined, "s1");
    const views = new SignInViews(extension.hub);
    const viewer = newReceivingKey();
    await views.start({ url: "https://app.squareup.com/login", viewerKey: viewer.publicKey });
    const held = newestTab(fake);
    fake.session.closed();
    const again = connectFake(extension, token, "Personal", undefined, "install-1", "s1", [
      tabAt(held),
    ]);
    expect(again.closed).toEqual([]);
    expect(extension.hub.heldForPerson(extension.hub.profiles()[0]!, held)).toBe(true);
    expect(views.open()).toHaveLength(1);
  });

  it("refuses input aimed at a frame it never showed, or one with no history entry", async () => {
    const { fake, views, viewer } = start();
    const { viewId } = await views.start({
      url: "https://app.squareup.com/login",
      viewerKey: viewer.publicKey,
    });
    const main = newestTab(fake);
    // Never shown: the viewer cannot name a document it was not sent.
    await expect(
      views.input(viewId, { type: "click", frame: `${main}:1`, x: 1, y: 1 }),
    ).rejects.toThrow(/page changed/);
    fake.tabs.get(main)!.entry = -1;
    const shown = openFrame((await views.frame(viewId)).sealed, viewer).frame;
    expect(shown).toBe(`${main}:-1`);
    await expect(views.input(viewId, { type: "click", frame: shown, x: 1, y: 1 })).rejects.toThrow(
      /page changed/,
    );
  });

  it("closes a popup that a cancelled view's page opened after the end", async () => {
    const { extension, fake, views, viewer, profile } = start();
    const { viewId } = await views.start({
      url: "https://app.squareup.com/login",
      viewerKey: viewer.publicKey,
    });
    const main = newestTab(fake);
    await views.cancel(viewId);
    // The opener's hold is gone, so re-hold by hand as a late opener report would.
    fake.tabs.set(702, { id: 702, url: "https://x.example/", title: "", active: false });
    extension.hub.holdForPerson(profile(), 702, viewId, main);
    await vi.waitFor(() =>
      expect(
        fake.calls.some((call) => call.method === "chrome.tabs.remove" && call.params[0] === 702),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(extension.hub.heldForPerson(profile(), 702)).toBe(false));
  });

  it("leaves a held tab out of the Settings tab count", async () => {
    const { extension, views, viewer } = start();
    const before = (await extension.check()).profiles[0]!.tabCount;
    await views.start({ url: "https://app.squareup.com/login", viewerKey: viewer.publicKey });
    expect((await extension.check()).profiles[0]!.tabCount).toBe(before);
  });

  it("stops listening when disposed", async () => {
    const { views, viewer } = start();
    const { viewId } = await views.start({
      url: "https://app.squareup.com/login",
      viewerKey: viewer.publicKey,
    });
    await views.dispose();
    expect(views.open()).toEqual([]);
    await expect(views.frame(viewId)).rejects.toThrow(/ended/);
  });
});

const URL_1 = "https://app.squareup.com/login";

const tabAt = (id: number, url = URL_1) => ({ id, url, title: "Square", active: true });

/** What acted in a tab: everything but looking at which tabs there are. */
const driven = (fake: Fake) =>
  fake.calls.filter(({ method }) => !["chrome.tabs.query", "chrome.tabs.get"].includes(method));

/** Sends one CDP event of a tab, as the extension forwards it. */
const cdpEvent = (fake: Fake, tabId: number, method: string, params: object) =>
  fake.session.receive(
    JSON.stringify({ method: "chrome.debugger.onEvent", params: [{ tabId }, method, params] }),
  );

describe("a sign-in tab the service lost sight of (1488 AC-02, AC-06)", () => {
  /** A view open in Chrome session `s1`, whose service then dies without a goodbye. */
  async function crashed(
    session: string | undefined = "s1",
    before: (first: ReturnType<typeof setup>, fake: Fake, viewId: string) => unknown = () => {},
  ) {
    const first = setup();
    const fake = connectFake(
      first.extension,
      first.token,
      "Personal",
      undefined,
      "install-1",
      session,
    );
    const viewer = newReceivingKey();
    const { viewId } = await first.extension.signIn.views.start({
      url: URL_1,
      viewerKey: viewer.publicKey,
    });
    const held = newestTab(fake);
    await before(first, fake, viewId);
    const file = NodePath.join(first.stateDir, "browser-extension", "person-holds.json");
    return { ...first, held, file };
  }
  /** The next service on the same folder, and the same Chrome with the tab still open. */
  function restarted(
    stateDir: string,
    held: number,
    session?: string,
    open: ReadonlyArray<FakeTab> = [tabAt(held)],
    install = "install-1",
  ) {
    const next = setup(stateDir);
    const tools = new ChromeTools(next.extension.hub);
    const fake = connectFake(
      next.extension,
      next.token,
      "Personal",
      undefined,
      install,
      session,
      open,
    );
    return { ...next, tools, fake };
  }

  it("keeps the tab from threads after a crash, and closes it", async () => {
    const { stateDir, held, file } = await crashed();
    // What is kept says which tab, never where it is or who signs in.
    const kept = NodeFS.readFileSync(file, "utf8");
    expect(kept).not.toMatch(/squareup|https/);
    expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
    const { extension, tools, fake } = restarted(stateDir, held, "s1");
    const profile = extension.hub.profiles()[0]!;
    expect(extension.hub.heldForPerson(profile, held)).toBe(true);
    await expect(tools.screenshot("t1", { tabId: held })).rejects.toMatchObject({
      code: "tab_in_use",
    });
    await vi.waitFor(() => expect(extension.hub.heldForPerson(profile, held)).toBe(false));
    expect(fake.tabs.has(held)).toBe(false);
    expect(NodeFS.readFileSync(file, "utf8")).not.toContain(`"tabId":${held}`);
  });

  it.each([
    ["another Chrome session", "s1", "s2"],
    ["a Chrome session it cannot compare", "s1", undefined],
  ] as Array<[string, string, string | undefined]>)(
    "in %s keeps the id from threads but never closes it",
    async (_, before, after) => {
      const { stateDir, held } = await crashed(before);
      const { extension, tools, fake } = restarted(stateDir, held, after);
      const profile = extension.hub.profiles()[0]!;
      const listed = await tools.tabs("t1", undefined);
      expect(listed.tabs.map((tab) => tab.tabId)).not.toContain(held);
      await expect(tools.screenshot("t1", { tabId: held })).rejects.toMatchObject({
        code: "tab_in_use",
      });
      expect(fake.tabs.has(held)).toBe(true);
      expect(driven(fake)).toEqual([]);
      // Not even a view may drive an id that is no longer proven.
      await expect(
        extension.hub.call(
          profile.id,
          "chrome.debugger.attach",
          [{ tabId: held }],
          1_000,
          profile.personTabs.get(held),
        ),
      ).rejects.toMatchObject({ code: "tab_in_use" });
    },
  );

  it("opens no sign-in when the hold could not be kept", async () => {
    const { extension, token, stateDir } = setup();
    const fake = connectFake(extension, token);
    // The holds file cannot be replaced: a folder is in its place.
    NodeFS.mkdirSync(NodePath.join(stateDir, "browser-extension", "person-holds.json", "x"), {
      recursive: true,
    });
    const viewer = newReceivingKey();
    await expect(
      extension.signIn.views.start({ url: URL_1, viewerKey: viewer.publicKey }),
    ).rejects.toThrow(/could not save the hold/);
    expect(cdpCalls(fake, "Page.navigate")).toEqual([]);
    expect([...fake.tabs.keys()]).toEqual([1]);
  });

  it("ends as tab_closed when the tab was closed while the extension was away", async () => {
    const { connect, fake, views, ends, viewer } = start();
    const { viewId } = await views.start({ url: URL_1, viewerKey: viewer.publicKey });
    fake.session.closed();
    connect();
    await vi.waitFor(() => expect(ends).toEqual([[viewId, "tab_closed"]]));
    expect(views.open()).toEqual([]);
  });

  it("watches the tab again after a reconnect, with no viewer pulling frames", async () => {
    const { connect, fake, views, ends, viewer } = start();
    const { viewId } = await views.start({ url: URL_1, viewerKey: viewer.publicKey });
    const held = newestTab(fake);
    fake.session.closed();
    // The tab is still there when the extension comes back, so it is attached again.
    const back = connect([tabAt(held)]);
    await vi.waitFor(() =>
      expect(back.calls.map((c) => c.method)).toContain("chrome.debugger.attach"),
    );
    expect(ends).toEqual([]);
    back.session.receive(JSON.stringify({ method: "chrome.tabs.onRemoved", params: [held] }));
    await vi.waitFor(() => expect(ends).toEqual([[viewId, "tab_closed"]]));
  });

  it.each([
    ["Chrome started anew", "s1", "s2"],
    ["an extension names no Chrome session", undefined, undefined],
    ["the Chrome session is no longer named", "s1", undefined],
  ] as Array<[string, string | undefined, string | undefined]>)(
    "shows nothing more once %s, whatever tab has the id now",
    async (_, before, after) => {
      const { extension, token } = setup();
      const connect = (session: string | undefined, open: Parameters<typeof connectFake>[6] = []) =>
        connectFake(extension, token, "Personal", undefined, "install-1", session, open);
      const fake = connect(before);
      const ends: string[] = [];
      const views = new SignInViews(extension.hub, { onEnd: (_, end) => ends.push(end) });
      const viewer = newReceivingKey();
      const { viewId } = await views.start({ url: URL_1, viewerKey: viewer.publicKey });
      const held = newestTab(fake);
      fake.session.closed();
      const anew = connect(after, [tabAt(held, "https://bank.example/")]);
      await expect(views.frame(viewId)).rejects.toThrow(/ended/);
      await vi.waitFor(() => expect(ends).toEqual(["tab_closed"]));
      expect(anew.tabs.has(held)).toBe(true);
      expect(driven(anew)).toEqual([]);
    },
  );

  it.each([
    ["half a file", '{"holds":[{"install":"install-1","sess'],
    ["an empty file", ""],
    ["no list", "{}"],
    ["a damaged entry", '{"holds":[{"install":"install-1","tabId":"100"}]}'],
  ])("with %s, keeps every tab that was open from threads and closes none", async (_, text) => {
    const { stateDir, held, file } = await crashed();
    NodeFS.writeFileSync(file, text);
    const first = restarted(stateDir, held, "s1");
    expect((await first.tools.tabs("t1", undefined)).tabs).toEqual([]);
    for (const tabId of [1, held])
      await expect(first.tools.screenshot("t1", { tabId })).rejects.toMatchObject({
        code: "tab_in_use",
      });
    expect(driven(first.fake)).toEqual([]);
    // A tab opened from now on is no sign-in tab, so threads keep working in their own.
    const opened = await first.tools.open("t1", { url: "https://example.com/" });
    const ids = async () => (await first.tools.tabs("t1", undefined)).tabs.map((tab) => tab.tabId);
    expect(await ids()).toEqual([opened.tabId]);
    // The next service still knows.
    const second = restarted(stateDir, held, "s1");
    expect((await second.tools.tabs("t1", undefined)).tabs.map((tab) => tab.tabId)).not.toContain(
      held,
    );
  });

  it("remembers a damaged file for a Chrome profile that connects after another restart", async () => {
    const { stateDir, held, file } = await crashed();
    NodeFS.writeFileSync(file, "");
    const other = restarted(stateDir, held, "x1", [], "install-2");
    expect((await other.tools.tabs("t1", undefined)).tabs).toEqual([]);
    const back = restarted(stateDir, held, "s1");
    expect((await back.tools.tabs("t1", undefined)).tabs).toEqual([]);
    expect(driven(back.fake)).toEqual([]);
    // Once for each profile: what it opens later is not set aside at the next restart.
    const later = restarted(stateDir, held, "s1", [tabAt(held), tabAt(900)]);
    expect((await later.tools.tabs("t1", undefined)).tabs.map((tab) => tab.tabId)).toEqual([900]);
  });

  it("lets go of the tab after Done, and does not close it, when the service died in between", async () => {
    const { stateDir, held } = await crashed("s1", async (first, fake, viewId) => {
      fake.session.closed();
      await first.extension.signIn.views.done(viewId);
    });
    const { extension, fake, tools } = restarted(stateDir, held, "s1");
    const profile = extension.hub.profiles()[0]!;
    await vi.waitFor(() => expect(extension.hub.heldForPerson(profile, held)).toBe(false));
    expect(fake.tabs.has(held)).toBe(true);
    expect((await tools.tabs("t1", undefined)).tabs.map((tab) => tab.tabId)).toContain(held);
  });

  it("sets aside a tab that came after the sign-in tab, for its opener may have closed", async () => {
    const { connect, fake, views, tools, viewer } = start();
    await views.start({ url: URL_1, viewerKey: viewer.publicKey });
    const held = newestTab(fake);
    fake.session.closed();
    const back = connect([tabAt(held), tabAt(held + 5, "https://accounts.example/")]);
    expect((await tools.tabs("t1", undefined)).tabs.map((tab) => tab.tabId)).toEqual([1]);
    await expect(tools.screenshot("t1", { tabId: held + 5 })).rejects.toMatchObject({
      code: "tab_in_use",
    });
    expect(back.tabs.has(held + 5)).toBe(true);
  });

  it("sets aside every open tab once when Chrome started anew with a sign-in open", async () => {
    const { stateDir, held } = await crashed();
    // Chrome restored the sign-in tab under another, lower id.
    const anew = restarted(stateDir, held, "s2", [tabAt(50)]);
    expect((await anew.tools.tabs("t1", undefined)).tabs).toEqual([]);
    expect(driven(anew.fake)).toEqual([]);
    const later = restarted(stateDir, held, "s3", [tabAt(60)]);
    expect((await later.tools.tabs("t1", undefined)).tabs.map((tab) => tab.tabId)).toEqual([60]);
  });

  /** Connects and drops again before Chrome could say which tabs are open. */
  const cutShort = (
    { extension, token }: Pick<ReturnType<typeof setup>, "extension" | "token">,
    session: string,
    open: ReadonlyArray<FakeTab>,
  ) =>
    connectFake(extension, token, "Personal", undefined, "install-1", session, open, [
      ["chrome.tabs.query", "Tabs cannot be queried right now."],
    ]).session.closed();

  it.each([
    ["by the extension", false],
    ["by a restart of the service", true],
  ])(
    "still sets every tab aside after Chrome started anew, when cut short %s",
    async (_, again) => {
      const { stateDir, held } = await crashed();
      let next = setup(stateDir);
      cutShort(next, "s2", [tabAt(50)]);
      if (again) next = setup(stateDir);
      const tools = new ChromeTools(next.extension.hub);
      connectFake(next.extension, next.token, "Personal", undefined, "install-1", "s2", [
        tabAt(50),
      ]);
      expect((await tools.tabs("t1", undefined)).tabs).toEqual([]);
      expect(held).not.toBe(50);
    },
  );

  it("still sets a popup aside whose opener closed, when the sign-in tab was let go first", async () => {
    const { stateDir, held, file } = await crashed();
    const popup = tabAt(held + 5, "https://accounts.example/");
    const next = setup(stateDir);
    // Threads' look at the tabs never ends on this connection; the view's own clean-up does.
    vi.spyOn(
      next.extension.hub as unknown as { sweep: () => Promise<void> },
      "sweep",
    ).mockReturnValue(new Promise(() => {}));
    const cut = connectFake(next.extension, next.token, "Personal", undefined, "install-1", "s1", [
      popup,
    ]);
    await vi.waitFor(() =>
      expect(NodeFS.readFileSync(file, "utf8")).not.toContain(`"tabId":${held},`),
    );
    cut.session.closed();
    const { tools } = restarted(stateDir, held, "s1", [popup]);
    expect((await tools.tabs("t1", undefined)).tabs.map((tab) => tab.tabId)).toEqual([1]);
  });

  it.each([
    ["the same Chrome session", "s1"],
    ["another Chrome session", "s2"],
    ["a Chrome session nobody named", undefined],
  ] as Array<[string, string | undefined]>)(
    "after Done while away, threads have every tab again in %s",
    async (_, session) => {
      const { extension, token } = setup();
      const connect = (named: string | undefined, open: ReadonlyArray<FakeTab> = []) =>
        connectFake(extension, token, "Personal", undefined, "install-1", named, open);
      const fake = connect("s1");
      const viewer = newReceivingKey();
      const { views } = extension.signIn;
      const { viewId } = await views.start({ url: URL_1, viewerKey: viewer.publicKey });
      const held = newestTab(fake);
      fake.session.closed();
      await views.done(viewId);
      const back = connect(session, [tabAt(held), tabAt(held + 5)]);
      const tools = new ChromeTools(extension.hub);
      await vi.waitFor(async () =>
        expect((await tools.tabs("t1", undefined)).tabs.map((tab) => tab.tabId)).toEqual([
          1,
          held,
          held + 5,
        ]),
      );
      expect(back.tabs.size).toBe(3);
    },
  );

  it.each([true, false])("ends with a popup nobody reported (Done: %s)", async (done) => {
    const { fake, views, tools, viewer } = start();
    const { viewId } = await views.start({ url: URL_1, viewerKey: viewer.publicKey });
    const held = newestTab(fake);
    fake.tabs.set(702, { ...tabAt(702), openerTabId: 701 });
    fake.tabs.set(701, { ...tabAt(701), openerTabId: held });
    await (done ? views.done(viewId) : views.cancel(viewId));
    const left = done ? [1, held, 701, 702] : [1];
    await vi.waitFor(() => expect([...fake.tabs.keys()].toSorted((a, b) => a - b)).toEqual(left));
    const listed = (await tools.tabs("t1", undefined)).tabs.map((tab) => tab.tabId);
    expect(listed.toSorted((a, b) => a - b)).toEqual(left);
  });

  it.each([
    ["the same Chrome session", "s1"],
    ["another Chrome session", "s2"],
  ])(
    "sets nothing aside after Done, though a look at the tabs was cut short before, in %s",
    async (_, session) => {
      const { extension, token } = setup();
      const connect = (named: string, open: ReadonlyArray<FakeTab> = []) =>
        connectFake(extension, token, "Personal", undefined, "install-1", named, open);
      const fake = connect("s1");
      const viewer = newReceivingKey();
      const { views } = extension.signIn;
      const { viewId } = await views.start({ url: URL_1, viewerKey: viewer.publicKey });
      const held = newestTab(fake);
      fake.session.closed();
      cutShort({ extension, token }, "s1", [tabAt(held), tabAt(held + 5)]);
      await views.done(viewId);
      connect(session, [tabAt(held), tabAt(held + 5)]);
      const tools = new ChromeTools(extension.hub);
      await vi.waitFor(async () =>
        expect((await tools.tabs("t1", undefined)).tabs.map((tab) => tab.tabId)).toEqual([
          1,
          held,
          held + 5,
        ]),
      );
    },
  );

  // How an install that sends no id is known: the extension and the label two profiles may share.
  const LEGACY = "ext-Personal\u0000Personal";

  it.each([
    [
      "its own unfinished clean-up",
      {
        holds: [],
        aside: [
          { install: "install-1", viewId: "a", session: "s1", above: 0 },
          { install: LEGACY, viewId: "b", session: "s1", above: 100 },
        ],
      },
    ],
    ["lost holds", { holds: [], lost: [LEGACY] }],
  ])("a profile with an id keeps %s when an older one shares its label", async (_, saved) => {
    const { stateDir, held, file } = await crashed();
    NodeFS.writeFileSync(file, JSON.stringify(saved));
    const { tools } = restarted(stateDir, held, "s1", [tabAt(50)]);
    expect((await tools.tabs("t1", undefined)).tabs).toEqual([]);
  });

  // Listed before the popup that opened it, so one pass over the list does not find it.
  const chain = (held: number) => [
    { ...tabAt(702, "https://accounts.example/"), openerTabId: 701 },
    { ...tabAt(701, "https://x.example/"), openerTabId: held },
    tabAt(held),
  ];

  it("holds popups that opened while the service was down, and closes them all", async () => {
    const { stateDir, held } = await crashed();
    const { tools, fake } = restarted(stateDir, held, "s1", chain(held));
    const shot = tools.screenshot("t1", { tabId: 702 });
    const listed = tools.tabs("t1", undefined);
    await expect(shot).rejects.toMatchObject({ code: "tab_in_use" });
    expect((await listed).tabs.map((tab) => tab.tabId)).toEqual([1]);
    await vi.waitFor(() => expect([...fake.tabs.keys()]).toEqual([1]));
  });

  it("holds popups that opened while the extension was away, and lets no thread act before", async () => {
    const { connect, fake, views, tools, viewer, profile, extension } = start();
    const { viewId } = await views.start({ url: URL_1, viewerKey: viewer.publicKey });
    const held = newestTab(fake);
    fake.session.closed();
    const back = connect(chain(held));
    await expect(tools.screenshot("t1", { tabId: 702 })).rejects.toMatchObject({
      code: "tab_in_use",
    });
    expect(extension.hub.tabsHeldFor(profile(), viewId).toSorted()).toEqual([held, 701, 702]);
    await views.cancel(viewId);
    expect([...back.tabs.keys()]).toEqual([1]);
  });

  it("finds an unreported chain of popups when a thread names the last one", async () => {
    const { fake, views, tools, viewer } = start();
    await views.start({ url: URL_1, viewerKey: viewer.publicKey });
    const held = newestTab(fake);
    fake.tabs.set(702, { ...tabAt(702), openerTabId: 701 });
    fake.tabs.set(701, { ...tabAt(701), openerTabId: held });
    await expect(tools.screenshot("t1", { tabId: 702 })).rejects.toMatchObject({
      code: "tab_in_use",
    });
    expect((await tools.tabs("t1", undefined)).tabs.map((tab) => tab.tabId)).toEqual([1]);
  });

  it("refuses threads while Chrome does not say which tabs are open, then asks again", async () => {
    const { connect, fake, views, tools, viewer } = start();
    await views.start({ url: URL_1, viewerKey: viewer.publicKey });
    const held = newestTab(fake);
    fake.session.closed();
    connect(chain(held), [["chrome.tabs.query", "Tabs cannot be queried right now."]]);
    await expect(tools.tabs("t1", undefined)).rejects.toThrow(/cannot be queried/);
    expect((await tools.tabs("t1", undefined)).tabs.map((tab) => tab.tabId)).toEqual([1]);
  });
});

describe("the passkey notice (1488 AC-10)", () => {
  async function asked() {
    let now = 1_000;
    const { fake, views, viewer } = start({ now: () => now });
    const { viewId } = await views.start({ url: URL_1, viewerKey: viewer.publicKey });
    const main = newestTab(fake);
    const ask = () =>
      cdpEvent(fake, main, "Runtime.bindingCalled", {
        name: "__swcSignInPasskey",
        payload: JSON.stringify({ kind: "get", rpId: "" }),
      });
    const notice = async () => {
      now += 1_000;
      return openFrame((await views.frame(viewId)).sealed, viewer).passkey;
    };
    cdpEvent(fake, main, "Page.frameNavigated", { frame: { id: "main" } });
    ask();
    await vi.waitFor(async () => expect(await notice()).toBeDefined());
    return { fake, main, ask, notice };
  }

  it("clears on reload and does not come back with Back", async () => {
    const { fake, main, notice } = await asked();
    // A reload keeps the history entry, so the entry id alone cannot tell.
    cdpEvent(fake, main, "Page.frameNavigated", { frame: { id: "main" } });
    expect(await notice()).toBeUndefined();
  });

  it("goes for good once the page moved to another entry in the same document", async () => {
    const { fake, main, notice } = await asked();
    const tab = fake.tabs.get(main)!;
    const entry = tab.entry!;
    tab.entry = entry + 1;
    cdpEvent(fake, main, "Page.navigatedWithinDocument", { frameId: "main" });
    await vi.waitFor(async () => expect(await notice()).toBeUndefined());
    tab.entry = entry;
    expect(await notice()).toBeUndefined();
  });

  it("goes when the page puts another address on the same history entry", async () => {
    const { fake, main, notice } = await asked();
    fake.tabs.get(main)!.url = `${URL_1}/code`;
    cdpEvent(fake, main, "Page.navigatedWithinDocument", {
      frameId: "main",
      url: `${URL_1}/code`,
    });
    expect(await notice()).toBeUndefined();
    fake.tabs.get(main)!.url = URL_1;
    expect(await notice()).toBeUndefined();
  });

  it("goes when the debugger let go, for nothing said what the page did meanwhile", async () => {
    const { fake, main, notice } = await asked();
    fake.session.receive(
      JSON.stringify({
        method: "chrome.debugger.onDetach",
        params: [{ tabId: main }, "target_closed"],
      }),
    );
    expect(await notice()).toBeUndefined();
  });

  it("stays when only a frame inside the page moves on, or the page keeps its address", async () => {
    const { fake, main, notice } = await asked();
    cdpEvent(fake, main, "Page.navigatedWithinDocument", { frameId: "ad", url: "https://ad.x/#2" });
    cdpEvent(fake, main, "Page.navigatedWithinDocument", { frameId: "main", url: URL_1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await notice()).toBeDefined();
  });

  it("stays while only a frame inside the page navigates", async () => {
    const { fake, main, notice } = await asked();
    cdpEvent(fake, main, "Page.frameNavigated", { frame: { id: "ad", parentId: "main" } });
    expect(await notice()).toBeDefined();
  });

  it.each([
    ["Page.frameNavigated", { frame: { id: "main" } }],
    ["Page.navigatedWithinDocument", { frameId: "main", url: `${URL_1}/code` }],
  ])("never lands on the page that came after the one that asked (%s)", async (method, params) => {
    const { fake, main, ask, notice } = await asked();
    cdpEvent(fake, main, "Page.frameNavigated", { frame: { id: "main" } });
    // Asked, then moved on before Chrome told the view where the page was.
    ask();
    cdpEvent(fake, main, method, params);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await notice()).toBeUndefined();
  });
});

/** A profile whose Chrome says another debugger already holds every new tab. */
function connectFakeAttachFails() {
  const { extension, token } = setup();
  const fake = connectFake(extension, token);
  const views = new SignInViews(extension.hub);
  // Answer the first chrome.debugger.attach with Chrome's "already attached" error.
  const hub = extension.hub;
  const call = hub.call.bind(hub);
  hub.call = ((profileId, method, params, timeoutMs, person) =>
    method === "chrome.debugger.attach"
      ? Promise.reject(new Error("Another debugger is already attached to the tab with id: 1."))
      : call(profileId, method, params, timeoutMs, person)) as typeof hub.call;
  return { fake, views };
}
