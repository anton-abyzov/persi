// @effect-diagnostics-next-line nodeBuiltinImport:off - reads this repository's own source files.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - joins paths under this repository.
import * as NodePath from "node:path";

import {
  CLIENT_GUARDED_RPC_SCOPES,
  SCREEN_SHARE_HOST_PATH,
  SCREEN_SHARE_ROUTE_PREFIX,
  SCREEN_SHARE_VIEW_PATH,
  ScreenShareHostInbound,
  ScreenShareHostOutbound,
  ScreenShareSetupAck,
  ScreenShareTakenBackBy,
  WS_METHODS,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  hostHelloProof,
  screenShareSocketOf,
  screenShareSocketRefusal,
  viewerSessionEnd,
} from "./ScreenShareHttp.ts";

/**
 * Screen sharing has no path an agent can take (1490 AC-16): no RPC method, so
 * nothing a scope could unlock, no MCP tool, and no HTTP route but the two
 * guarded sockets, the two setup routes (1519) and the two access routes (2101).
 * The setup routes read state and put a notice up at the machine. The access
 * routes show and narrow what a person there allowed, and never give. All four
 * are for a person's approved device only. These fail the day someone adds one
 * without deciding to.
 */
const SCREEN_SHARE = /screen[-_ ]?shar/i;
const serverSource = NodePath.resolve(import.meta.dirname, "..");

const filesUnder = (folder: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(folder, entry.name);
    if (entry.isDirectory()) return filesUnder(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });

describe("screen sharing has no agent path", () => {
  it("offers no Unlock RPC, tool name or HTTP route", () => {
    const names = [
      ...Object.keys(WS_METHODS),
      ...Object.values(WS_METHODS),
      ...Object.keys(CLIENT_GUARDED_RPC_SCOPES),
    ];
    expect(names.filter((name) => /unlock/i.test(String(name)))).toEqual([]);
    // Match actual identifiers and route literals, not prose about Git worktrees.
    const identifiers = /["'`][A-Za-z0-9._:/-]*unlock(?:[A-Z_./:-][A-Za-z0-9._:/-]*)?["'`]/iu;
    const files = ["mcp", "screenShare"].flatMap((dir) =>
      filesUnder(NodePath.join(serverSource, dir)),
    );
    const exposed = files.filter(
      (file) => !file.endsWith(".test.ts") && identifiers.test(NodeFS.readFileSync(file, "utf8")),
    );
    expect(exposed.map((file) => NodePath.relative(serverSource, file))).toEqual([]);
    for (const prefix of [
      SCREEN_SHARE_ROUTE_PREFIX,
      SCREEN_SHARE_HOST_PATH,
      SCREEN_SHARE_VIEW_PATH,
    ]) {
      expect(screenShareSocketOf(`${prefix}/unlock`, "websocket")).toBeNull();
      expect(screenShareSocketOf(`${prefix}/unlock`, undefined)).toBeNull();
    }
  });

  it("no RPC method names it", () => {
    const named = [...Object.keys(WS_METHODS), ...Object.values(WS_METHODS)].filter((name) =>
      SCREEN_SHARE.test(String(name)),
    );
    expect(named).toEqual([]);
    expect(
      Object.keys(CLIENT_GUARDED_RPC_SCOPES).filter((name) => SCREEN_SHARE.test(name)),
    ).toEqual([]);
  });

  it("no MCP toolkit mentions it", () => {
    const files = filesUnder(NodePath.join(serverSource, "mcp"));
    expect(files.length).toBeGreaterThan(20);
    expect(files.filter((file) => SCREEN_SHARE.test(NodeFS.readFileSync(file, "utf8")))).toEqual(
      [],
    );
  });

  it("answers only the two socket paths, and only as a WebSocket", () => {
    expect(screenShareSocketOf(SCREEN_SHARE_HOST_PATH, "websocket")).toBe("host");
    expect(screenShareSocketOf(SCREEN_SHARE_VIEW_PATH, "WebSocket")).toBe("view");
    const others = [
      SCREEN_SHARE_ROUTE_PREFIX,
      `${SCREEN_SHARE_ROUTE_PREFIX}/`,
      `${SCREEN_SHARE_ROUTE_PREFIX}/status`,
      `${SCREEN_SHARE_ROUTE_PREFIX}/frame`,
      `${SCREEN_SHARE_ROUTE_PREFIX}/grants`,
      `${SCREEN_SHARE_HOST_PATH}/`,
      `${SCREEN_SHARE_VIEW_PATH}/x`,
      `${SCREEN_SHARE_VIEW_PATH}%2f`,
      SCREEN_SHARE_VIEW_PATH.toUpperCase(),
    ];
    for (const path of others) expect(screenShareSocketOf(path, "websocket")).toBeNull();
    // A plain request gets nothing, not even on the two paths.
    for (const path of [SCREEN_SHARE_HOST_PATH, SCREEN_SHARE_VIEW_PATH]) {
      expect(screenShareSocketOf(path, undefined)).toBeNull();
      expect(screenShareSocketOf(path, "h2c")).toBeNull();
    }
  });

  it("lets in no viewer whose session has no end", () => {
    expect(viewerSessionEnd(undefined)).toBeNull();
    expect(viewerSessionEnd(DateTime.makeUnsafe(1_800_000_000_000))).toBe(1_800_000_000_000);
    const device = { device: {} };
    expect(
      screenShareSocketRefusal({ socket: "view", ownApp: false, device, expiresAtMs: null }),
    ).toBe("session_without_expiry");
    expect(
      screenShareSocketRefusal({ socket: "view", ownApp: false, device, expiresAtMs: 1 }),
    ).toBeNull();
  });

  it("refuses a socket for every reason but being the right kind of caller", () => {
    const device = { device: {} };
    const refusal = screenShareSocketRefusal;
    // A host is this machine's app or nothing; a device is no help to it.
    expect(refusal({ socket: "host", ownApp: false, device: null, expiresAtMs: 1 })).toBe(
      "not_this_machines_app",
    );
    expect(refusal({ socket: "host", ownApp: false, device, expiresAtMs: 1 })).toBe(
      "not_this_machines_app",
    );
    expect(refusal({ socket: "host", ownApp: true, device: null, expiresAtMs: null })).toBeNull();
    // A viewer is a person's approved device; being the app is no help to it.
    expect(refusal({ socket: "view", ownApp: true, device: null, expiresAtMs: 1 })).toBe(
      "not_a_persons_device",
    );
    expect(
      refusal({ socket: "view", ownApp: true, device: { refusal: "agent" }, expiresAtMs: 1 }),
    ).toBe("agent");
  });

  it("reads a host's proof only from a small hello", () => {
    expect(hostHelloProof(JSON.stringify({ t: "hello", proof: "abc" }))).toBe("abc");
    expect(hostHelloProof(JSON.stringify({ t: "status", proof: "abc" }))).toBeNull();
    expect(hostHelloProof(JSON.stringify({ t: "hello", proof: 7 }))).toBeNull();
    expect(hostHelloProof(JSON.stringify({ t: "hello", proof: "x".repeat(600) }))).toBeNull();
    expect(hostHelloProof("not json")).toBeNull();
    expect(hostHelloProof(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it("no message of the host socket turns sharing on or grants a device (2081)", () => {
    // Server to host: what a remote caller can make the app hear. Nothing in it enables or grants.
    const tags = (schema: { readonly members: ReadonlyArray<unknown> }) =>
      schema.members.map(
        (member) => (member as { fields: { t: { literal: string } } }).fields.t.literal,
      );
    expect(tags(ScreenShareHostInbound)).toEqual([
      "attached",
      "open",
      "closed",
      "setup_request",
      "challenge",
      // 2101, decided: these two show and narrow what a person allowed, and never give.
      "access_request",
      "take_back",
    ]);
    expect(tags(ScreenShareHostOutbound)).toEqual([
      "hello",
      "status",
      "close",
      "setup_ack",
      "system_hello",
      "system_proof",
      // 2101: the host's answers to those two.
      "access",
      "taken_back",
    ]);
    // An ask carries a device and an id, and no word the app could act on.
    const ask = ScreenShareHostInbound.members[3] as { fields: Record<string, unknown> };
    expect(Object.keys(ask.fields).toSorted()).toEqual(["device", "id", "t"]);
    // The app's answer to an ask is one of three facts about a reminder.
    expect(ScreenShareSetupAck.literals).toEqual(["queued", "shown", "cannot"]);
    // The relay sends an ask from one place, and answering one never writes the host's status.
    const relay = NodeFS.readFileSync(
      NodePath.join(serverSource, "screenShare", "ScreenShareRelay.ts"),
      "utf8",
    );
    expect(relay.match(/t: "setup_request"/g)).toHaveLength(1);
    const acked = relay.slice(relay.indexOf("private acked("), relay.indexOf("private hostGone("));
    expect(acked.length).toBeGreaterThan(100);
    expect(acked).not.toMatch(/status|enabled|grant/);
    expect(relay.match(/host\.status = /g)).toHaveLength(1);
  });

  it("the access messages can only show and narrow what a person allowed (2101)", () => {
    const fieldsOf = (index: number) =>
      (ScreenShareHostInbound.members[index] as { fields: Record<string, unknown> }).fields;
    // A question carries an id. A take-back names one device and who took it back: no word in it
    // says what the device may do, so none can give, widen or extend a grant.
    expect(Object.keys(fieldsOf(5)).toSorted()).toEqual(["id", "t"]);
    expect(Object.keys(fieldsOf(6)).toSorted()).toEqual(["by", "id", "t", "thumbprint"]);
    expect(Object.keys(ScreenShareTakenBackBy.fields).toSorted()).toEqual(["label", "shortId"]);
    // The relay sends each from one place, and the host's answer never writes the host's status.
    const relay = NodeFS.readFileSync(
      NodePath.join(serverSource, "screenShare", "ScreenShareRelay.ts"),
      "utf8",
    );
    expect(relay.match(/t: "access_request"/g)).toHaveLength(1);
    expect(relay.match(/t: "take_back"/g)).toHaveLength(1);
    const answered = relay.slice(
      relay.indexOf("private answered("),
      relay.indexOf("hostStanding(): "),
    );
    expect(answered.length).toBeGreaterThan(100);
    expect(answered).not.toMatch(/status|enabled|grant/);
  });

  it("only the two socket routes and the guard touch the relay", () => {
    const users = filesUnder(serverSource)
      .filter((file) => !file.includes(`${NodePath.sep}screenShare${NodePath.sep}`))
      .filter((file) =>
        /screenShare\/|ScreenShareRelay|ScreenShareHttp/.test(NodeFS.readFileSync(file, "utf8")),
      )
      .map((file) => NodePath.relative(serverSource, file));
    // 2018: the descriptor asks whether this machine's screen service has a key, and no more.
    expect(users).toEqual([NodePath.join("environment", "ServerEnvironment.ts"), "server.ts"]);
    const environment = NodeFS.readFileSync(
      NodePath.join(serverSource, "environment", "ServerEnvironment.ts"),
      "utf8",
    );
    expect(environment.match(/[^"]*screenShare\/[^"]*/g)).toEqual([
      "../screenShare/systemHostKey.ts",
    ]);
    // The service's standing is no session: only the host route may ask for it (2018).
    const standing = filesUnder(serverSource)
      .filter((file) => !file.endsWith(".test.ts"))
      .filter((file) =>
        /isSystemHostRequest|SystemHostStanding|systemHostProof/.test(
          NodeFS.readFileSync(file, "utf8"),
        ),
      )
      .map((file) => NodePath.relative(serverSource, file))
      .toSorted();
    expect(standing).toEqual([
      NodePath.join("auth", "personDevice.ts"),
      NodePath.join("screenShare", "ScreenShareHttp.ts"),
      NodePath.join("screenShare", "systemHostHandshake.ts"),
      NodePath.join("screenShare", "systemHostKey.ts"),
    ]);

    // Nothing outside this folder so much as names screen sharing, but the guard,
    // the capability flag and the one mount. A route cannot reach a relay it cannot name.
    const naming = filesUnder(serverSource)
      .filter((file) => !file.endsWith(".test.ts"))
      .filter((file) => !file.includes(`${NodePath.sep}screenShare${NodePath.sep}`))
      .filter((file) => SCREEN_SHARE.test(NodeFS.readFileSync(file, "utf8")))
      .map((file) => NodePath.relative(serverSource, file))
      .toSorted();
    expect(naming).toEqual([
      NodePath.join("auth", "personDevice.ts"),
      NodePath.join("environment", "ServerEnvironment.ts"),
      "server.ts",
    ]);
    // The relay is made once, inside the route layer, and handed to nothing else.
    const made = filesUnder(serverSource)
      .filter((file) => !file.endsWith(".test.ts"))
      .flatMap(
        (file) => NodeFS.readFileSync(file, "utf8").match(/new ScreenShareRelay[<(]/g) ?? [],
      );
    expect(made).toHaveLength(1);
    const http = NodeFS.readFileSync(
      NodePath.join(serverSource, "screenShare", "ScreenShareHttp.ts"),
      "utf8",
    );
    expect(http.match(/^export const \w+/gm)).toEqual([
      "export const hostHelloProof",
      "export const screenShareSocketOf",
      "export const viewerSessionEnd",
      "export const screenShareSocketRefusal",
      "export const routeLayer",
    ]);
    const server = NodeFS.readFileSync(NodePath.join(serverSource, "server.ts"), "utf8");
    expect(server.match(/ScreenShareHttp\.(?!ts")\w+/g)).toEqual(["ScreenShareHttp.routeLayer"]);
  });
});
