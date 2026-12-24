// @effect-diagnostics-next-line nodeBuiltinImport:off -- A private fixture exercises atomic credential replacement.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The fixture uses a native temporary directory.
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { ScreenShareHost, type HostSocket } from "../screenShare/ScreenShareHost.ts";
import { resolveDesktopServiceBearer } from "./desktopServiceCredential.ts";
import {
  bearerRejected,
  DesktopServiceBearerRenewal,
  renewalDue,
  requestDesktopServiceTicket,
  startBearerRenewal,
} from "./desktopServiceBearerRenewal.ts";

const day = 86_400_000;
describe("installed desktop bearer", () => {
  it("uses the same seven-day cutoff for stored and cached credentials", () => {
    const cache = new DesktopServiceBearerRenewal();
    expect(cache.lookup(0).kind).toBe("resolve");
    cache.remember("original", 8 * day, 0);
    expect(renewalDue(8 * day, day)).toBe(false);
    expect(cache.lookup(day).kind).toBe("cached");
    expect(renewalDue(8 * day, day + 1)).toBe(true);
    expect(cache.lookup(day + 1).kind).toBe("resolve");
    expect(cache.replacing("original")).toBe(true);
    expect(cache.replacing("another")).toBe(false);
  });

  it("replaces a rejected token once and ignores late rejections of the old token", () => {
    const cache = new DesktopServiceBearerRenewal();
    cache.remember("old", undefined, 0);
    expect(cache.lookup(day).kind).toBe("cached");
    cache.reject("old");
    expect(cache.lookup(day).kind).toBe("resolve");
    cache.remember("new", 31 * day, day);
    cache.reject("old");
    expect(cache.lookup(day)).toEqual({ kind: "cached", token: "new" });
    cache.reject("new");
    expect(cache.lookup(day).kind).toBe("backoff");
    expect(cache.lookup(day + 60_000).kind).toBe("resolve");
  });

  it("allows a still-valid credential during transient renewal failure but never past expiry", () => {
    const cache = new DesktopServiceBearerRenewal();
    cache.remember("short", 10_000, 0);
    expect(cache.lookup(1).kind).toBe("cached");
    expect(cache.lookup(5_000).kind).toBe("resolve");
    expect(cache.lookup(5_001).kind).toBe("cached");
    expect(cache.lookup(10_000).kind).toBe("backoff");
  });
});

it("replaces the rejected encrypted copy and reuses the replacement after restart", async () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "service-renewal-"));
  try {
    let minted = 0;
    const cache = new DesktopServiceBearerRenewal();
    const resolve = (instance: DesktopServiceBearerRenewal) =>
      Effect.runPromise(
        resolveDesktopServiceBearer({
          filePath: NodePath.join(home, "credential.json"),
          key: "service",
          crypto: {
            isEncryptionAvailable: Effect.succeed(true),
            encryptString: (value) => Effect.succeed(new TextEncoder().encode("fixture:" + value)),
            decryptString: (value) => Effect.succeed(new TextDecoder().decode(value).slice(8)),
          },
          isReusable: (token) => Effect.succeed(!instance.replacing(token)),
          mint: Effect.sync(() => "fixture-" + ++minted),
        }),
      );
    const old = await resolve(cache);
    cache.remember(old, day * 30, 0);
    cache.reject(old);
    expect(cache.lookup(1).kind).toBe("resolve");
    const replacement = await resolve(cache);
    expect(replacement).not.toBe(old);
    expect(await resolve(new DesktopServiceBearerRenewal())).toBe(replacement);
    expect(minted).toBe(2);
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
});

it("only replaces a stored bearer on an authoritative credential rejection", () => {
  const invalid = { code: "auth_invalid", reason: "invalid_credential" };
  expect(bearerRejected(invalid)).toBe(true);
  expect(bearerRejected({ ...invalid, refusal: "device_not_approved" })).toBe(false);
  expect(bearerRejected({ ...invalid, reason: "device_reapproval_required" })).toBe(false);
  expect(bearerRejected("unavailable")).toBe(false);
});

it("renews an idle bearer on the first timer tick inside the seven-day window", async () => {
  const cache = new DesktopServiceBearerRenewal();
  let minted = 0;
  cache.remember("initial", 6 * day, 0);
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* startBearerRenewal(Effect.void, (now) =>
        Effect.sync(() => {
          if (!cache.due(now)) return;
          expect(cache.lookup(now).kind).toBe("resolve");
          minted++;
          cache.remember("replacement", now + 30 * day, now);
        }),
      );
      yield* TestClock.adjust("5 minutes");
      expect(minted).toBe(1);
      yield* TestClock.adjust("5 minutes");
      expect(minted).toBe(1);
      expect(cache.lookup(600_000)).toEqual({ kind: "cached", token: "replacement" });
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
});

it("reattaches the host after a rejected ticket without a restart", async () => {
  const cache = new DesktopServiceBearerRenewal();
  cache.remember("first", 30 * day, 0);
  const sent: string[] = [];
  const retries: Array<() => void> = [];
  const socket: HostSocket = {
    send: () => {},
    close: () => {},
    onMessage: null,
    onOpen: null,
    onClose: null,
  };
  const host = new ScreenShareHost({
    target: async () => {
      const found = cache.lookup(1);
      const token = found.kind === "cached" ? found.token : "second";
      if (found.kind === "resolve") cache.remember(token, 30 * day, 1);
      const ticket = await requestDesktopServiceTicket(
        new URL("http://service.test"),
        token,
        async (_url, options) => {
          sent.push(new Headers(options.headers).get("authorization")!);
          return sent.length === 1
            ? new Response(null, { status: 401 })
            : Response.json({ ticket: "ok" });
        },
      );
      if (!ticket) {
        cache.reject(token);
        return null;
      }
      return { url: "ws://service.test/?wsTicket=" + ticket, proof: "proof" };
    },
    proof: async () => "proof",
    open: () => socket,
    after: (_delay, run) => {
      retries.push(run);
      return () => {};
    },
    sessions: {
      status: () => ({ enabled: true, supported: true, busy: false }),
      opened: () => {},
      received: () => {},
      closed: () => {},
      disconnected: () => {},
    },
    onLink: () => {},
  });
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  host.start();
  await turn();
  expect(retries).toHaveLength(1);
  retries.shift()!();
  await turn();
  socket.onOpen?.();
  socket.onMessage?.(JSON.stringify({ t: "attached" }));
  expect(host.state).toBe("attached");
  expect(sent).toEqual(["Bearer first", "Bearer second"]);
  host.stop();
});

it("does not refresh a ticket blocked by a device approval hold", async () => {
  await expect(
    requestDesktopServiceTicket(new URL("http://service.test"), "test", async () =>
      Response.json(
        { code: "auth_invalid", reason: "invalid_credential", refusal: "device_not_approved" },
        { status: 401 },
      ),
    ),
  ).rejects.toThrow("ticket 401");
});
