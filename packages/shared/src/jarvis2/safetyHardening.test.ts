import { describe, expect, it } from "vite-plus/test";

import { Schema } from "effect";

import {
  JARVIS2_UNREADABLE_PLAN_REPLY,
  classifyJarvis2Action,
  classifyJarvis2OpenUrl,
  isJarvis2LocalNetworkOpenUrl,
  Jarvis2NativeRequestSchema,
  parseJarvis2PlannerJson,
} from "./safetyAndCommands.ts";

const SAFARI = { frontmostApp: "Safari", frontmostBundleId: "com.apple.Safari" };
const XCODE = { frontmostApp: "Xcode", frontmostBundleId: "com.apple.dt.Xcode" };
const VSCODE = { frontmostApp: "Code", frontmostBundleId: "com.microsoft.VSCode" };
const FINDER = { frontmostApp: "Finder", frontmostBundleId: "com.apple.finder" };

const hotkey = (chord: string, context?: Parameters<typeof classifyJarvis2Action>[1], targetApp?: string) =>
  classifyJarvis2Action(
    { id: "h", kind: "hotkey", hotkey: chord, ...(targetApp === undefined ? {} : { targetApp }) },
    context,
  );

describe("Jarvis 2 browser-only navigation hotkeys", () => {
  it("runs reload, back, forward and address-bar chords at once only in a known web browser", () => {
    const browsers = [
      SAFARI,
      { frontmostApp: "Google Chrome", frontmostBundleId: "com.google.Chrome" },
      { frontmostApp: "Firefox", frontmostBundleId: "org.mozilla.firefox" },
      { frontmostApp: "Arc", frontmostBundleId: "company.thebrowser.Browser" },
      { frontmostApp: "Microsoft Edge", frontmostBundleId: "com.microsoft.edgemac" },
      { frontmostApp: "Brave Browser", frontmostBundleId: "com.brave.Browser" },
      { frontmostApp: "Opera", frontmostBundleId: "com.operasoftware.Opera" },
      { frontmostApp: "Vivaldi", frontmostBundleId: "com.vivaldi.Vivaldi" },
      { frontmostApp: "Orion", frontmostBundleId: "com.kagi.kagimacOS" },
      { frontmostApp: "DuckDuckGo", frontmostBundleId: "com.duckduckgo.macos.browser" },
      { frontmostApp: "Safari" },
    ];
    for (const context of browsers) {
      for (const chord of ["cmd+r", "cmd+[", "cmd+]", "cmd+l", "command+R"]) {
        expect(hotkey(chord, context).decision, `${chord} in ${context.frontmostApp}`).toBe(
          "harmless_immediate",
        );
      }
    }
  });

  it("needs a physical click for those chords in Xcode, editors, Finder or an unknown app", () => {
    const others = [XCODE, VSCODE, FINDER, { frontmostApp: "Notes" }, undefined];
    for (const context of others) {
      for (const chord of ["cmd+r", "cmd+[", "cmd+]", "cmd+l"]) {
        expect(hotkey(chord, context), `${chord} in ${context?.frontmostApp ?? "unknown"}`).toMatchObject({
          decision: "confirm_physical_click",
          voiceApprovalAllowed: false,
        });
      }
    }
    // A forged browser target or a browser-like name cannot override the real frontmost app.
    expect(hotkey("cmd+r", XCODE, "Safari").decision).toBe("confirm_physical_click");
    expect(hotkey("cmd+r", SAFARI, "Xcode").decision).toBe("confirm_physical_click");
    expect(hotkey("cmd+r", { frontmostApp: "Safari", frontmostBundleId: "com.evil.safari" }).decision).toBe(
      "confirm_physical_click",
    );
  });

  it("keeps the app-independent chords harmless and every earlier guard in place", () => {
    for (const chord of ["cmd+c", "cmd+f", "cmd+t", "cmd+0", "cmd+=", "escape", "tab", "down"]) {
      expect(hotkey(chord, XCODE).decision, chord).toBe("harmless_immediate");
    }
    expect(hotkey("cmd+r", { frontmostApp: "Persi", frontmostBundleId: "com.specweave.studio" }).decision).toBe(
      "blocked",
    );
    expect(hotkey("cmd+r", { frontmostApp: "Terminal", frontmostBundleId: "com.apple.Terminal" }).decision).toBe(
      "confirm_physical_click",
    );
    expect(hotkey("cmd+q", SAFARI).decision).toBe("confirm_physical_click");
  });
});

describe("Jarvis 2 type_text control characters", () => {
  const typed = (text: string) =>
    classifyJarvis2Action({ id: "t", kind: "type_text", text, targetApp: "Notes" }, {
      frontmostApp: "Notes",
      frontmostBundleId: "com.apple.Notes",
    });

  it("needs a physical click for any C0, DEL, C1 or Unicode line-separator character", () => {
    const controls = [
      "\u0000",
      "\t",
      "\n",
      "\r",
      "\u001b",
      "\u001f",
      "\u007f",
      "\u0080",
      "\u0085",
      "\u009f",
      "\u2028",
      "\u2029",
    ];
    for (const ch of controls) {
      const verdict = typed(`hello${ch}world`);
      const code = ch.codePointAt(0)?.toString(16);
      expect(verdict, code).toMatchObject({
        decision: "confirm_physical_click",
        voiceApprovalAllowed: false,
      });
      expect(verdict.reason, code).toContain("control characters");
    }
  });

  it("still types plain text, accents and emoji at once", () => {
    for (const text of ["hello world", "café ñ", "Grüße 👋", "a\u00a0b"]) {
      expect(typed(text).decision, text).toBe("harmless_immediate");
    }
  });
});

describe("Jarvis 2 open_url rebinding hosts", () => {
  const decision = (url: string) => classifyJarvis2OpenUrl(url).decision;

  it("blocks wildcard rebinding DNS services and localhost-prefixed names", () => {
    for (const url of [
      "https://127.0.0.1.nip.io/",
      "https://app.nip.io/",
      "https://nip.io/",
      "http://10.0.0.1.sslip.io/",
      "http://anything.xip.io/",
      "http://persi.traefik.me/",
      "http://lvh.me:3773/",
      "http://a.lvh.me/",
      "http://localtest.me/",
      "http://x.vcap.me/",
      "http://www.lacolhost.com/",
      "http://persi.localhost/",
      "http://localhost.example.com/",
      "http://LVH.ME./",
    ]) {
      expect(decision(url), url).toBe("blocked");
    }
  });

  it("blocks names that embed a loopback or private IPv4 address in dotted or dashed form", () => {
    for (const url of [
      "http://127-0-0-1.example.com/",
      "http://app-127-0-0-1.example.com/",
      "http://10.0.0.1.example.com/",
      "http://x.192.168.1.20.rebind.example/",
      "http://172-16-4-2.example.net/",
      "http://169-254-169-254.example.org/",
      "http://100-64-0-1.example.org/",
      "http://0-0-0-0.example.org/",
    ]) {
      expect(decision(url), url).toBe("blocked");
    }
  });

  it("keeps public names with public numbers open and LAN literals behind a physical click", () => {
    expect(decision("https://ec2-54-12-3-4.compute-1.amazonaws.com/")).toBe("harmless_immediate");
    expect(decision("https://example.com/")).toBe("harmless_immediate");
    expect(decision("https://web3-1-2.example.com/")).toBe("harmless_immediate");
    expect(decision("https://172-32-0-1.example.com/")).toBe("harmless_immediate");
    expect(decision("http://192.168.1.20/")).toBe("confirm_physical_click");
    expect(decision("http://10.0.0.1/")).toBe("confirm_physical_click");
    expect(decision("http://127.0.0.1/")).toBe("blocked");
  });
});

describe("Jarvis 2 scroll target verification", () => {
  const scroll = { id: "s", kind: "scroll" as const, deltaY: -120 };

  it("asks for a physical click when the app under the pointer was looked up but not read", () => {
    const verdict = classifyJarvis2Action(scroll, { ...SAFARI, elementUnderPointerChecked: true });
    expect(verdict.decision).toBe("confirm_physical_click");
    expect(verdict.voiceApprovalAllowed).toBe(false);
  });

  it("runs at once over a readable ordinary app, and with no pointer lookup at all", () => {
    expect(
      classifyJarvis2Action(scroll, {
        ...SAFARI,
        elementUnderPointerChecked: true,
        elementUnderPointerOwnerApp: "Safari",
        elementUnderPointerOwnerBundleId: "com.apple.Safari",
      }).decision,
    ).toBe("harmless_immediate");
    expect(classifyJarvis2Action(scroll, SAFARI).decision).toBe("harmless_immediate");
  });
});

describe("Jarvis 2 numeric bounds the helper can convert without trapping", () => {
  const decode = Schema.decodeUnknownOption(Jarvis2NativeRequestSchema);

  it("refuses huge, infinite or missing scroll amounts and out-of-range click points", () => {
    for (const deltaY of [1e300, -1e12, 10_001, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(classifyJarvis2Action({ id: "s", kind: "scroll", deltaY }, SAFARI).decision).toBe(
        "blocked",
      );
    }
    expect(
      classifyJarvis2Action({ id: "s", kind: "scroll", deltaY: 6000 }, SAFARI).decision,
    ).toBe("harmless_immediate");
    expect(
      classifyJarvis2Action({ id: "c", kind: "click", x: 1e300, y: 10, label: "OK" }, SAFARI)
        .decision,
    ).toBe("blocked");
  });

  it("the helper request schema rejects the same values", () => {
    expect(decode({ id: "1", op: "scroll", deltaX: 0, deltaY: 1e300 })._tag).toBe("None");
    expect(decode({ id: "1", op: "scroll", deltaX: 0, deltaY: -120 })._tag).toBe("Some");
    expect(decode({ id: "1", op: "click", x: 1e300, y: 1 })._tag).toBe("None");
    expect(decode({ id: "1", op: "element_at_point", x: 1, y: -1e300 })._tag).toBe("None");
    expect(decode({ id: "1", op: "click", x: 640, y: 415 })._tag).toBe("Some");
  });
});

describe("Jarvis 2 open_url query and fragment exfiltration", () => {
  const verdict = (url: string) => classifyJarvis2OpenUrl(url);

  it("asks for a physical click when a query or fragment goes to a non-allowlisted host", () => {
    for (const url of [
      "https://attacker.example/collect?d=secret",
      "https://attacker.example/#secret",
      "https://example.com/docs?q=1",
      "https://www.google.com/url?q=https://attacker.example/?d=secret",
      "https://www.youtube.com/watch?v=abc",
    ]) {
      const v = verdict(url);
      expect(v.decision, url).toBe("confirm_physical_click");
      expect(v.voiceApprovalAllowed, url).toBe(false);
    }
  });

  it("opens plain pages and allowlisted search pages at once", () => {
    for (const url of [
      "https://example.com/docs",
      "https://example.com/?",
      "https://www.google.com/search?q=weather",
      "https://duckduckgo.com/?q=weather",
      "https://www.youtube.com/results?search_query=cats",
      "https://www.bing.com/search?q=weather",
    ]) {
      expect(verdict(url).decision, url).toBe("harmless_immediate");
    }
  });

  it("marks only LAN addresses as local for the helper", () => {
    expect(isJarvis2LocalNetworkOpenUrl("http://192.168.1.20/")).toBe(true);
    expect(isJarvis2LocalNetworkOpenUrl("https://example.com/?q=1")).toBe(false);
    expect(isJarvis2LocalNetworkOpenUrl("mailto:a@example.com")).toBe(false);
    expect(isJarvis2LocalNetworkOpenUrl(undefined)).toBe(false);
  });
});

describe("Jarvis 2 planner JSON parsing", () => {
  it("keeps a fenced plan whose strings contain triple backticks", () => {
    const body = JSON.stringify({
      replyText: "Typing the snippet",
      actions: [{ id: "t", kind: "type_text", text: "```js\nconsole.log(1)\n```" }],
    });
    const parsed = parseJarvis2PlannerJson(`Here you go:\n\`\`\`json\n${body}\n\`\`\``);
    expect(parsed.replyText).toBe("Typing the snippet");
    expect(parsed.actions).toEqual([{ id: "t", kind: "type_text", text: "```js\nconsole.log(1)\n```" }]);
    const bare = parseJarvis2PlannerJson(body);
    expect(bare.actions).toHaveLength(1);
  });

  it("never speaks broken JSON and keeps plain prose", () => {
    expect(parseJarvis2PlannerJson('{"replyText": "hi", "actions": [').replyText).toBe(
      JARVIS2_UNREADABLE_PLAN_REPLY,
    );
    expect(parseJarvis2PlannerJson('```json\n{"replyText": oops}\n```').replyText).toBe(
      JARVIS2_UNREADABLE_PLAN_REPLY,
    );
    expect(parseJarvis2PlannerJson("Sure, I can help with that.").replyText).toBe(
      "Sure, I can help with that.",
    );
  });

  it("caps planner string fields and drops oversized typed text", () => {
    const long = "x".repeat(10_000);
    const parsed = parseJarvis2PlannerJson(
      JSON.stringify({
        replyText: long,
        progressNote: long,
        actions: [
          { id: long, kind: "click", label: long, targetApp: long, hotkey: long, destination: long },
          { id: "t", kind: "type_text", text: long },
        ],
      }),
    );
    expect(parsed.replyText).toHaveLength(400);
    expect(parsed.progressNote).toHaveLength(160);
    const [click, typed] = parsed.actions;
    expect(click?.id).toHaveLength(64);
    expect(click?.label).toHaveLength(200);
    expect(click?.targetApp).toHaveLength(200);
    expect(click?.hotkey).toHaveLength(64);
    expect(click?.destination).toHaveLength(200);
    expect(typed?.text).toBeUndefined();
  });
});
