// @effect-diagnostics-next-line nodeBuiltinImport:off -- A private fixture exercises atomic credential replacement.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The fixture uses a native temporary directory.
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { resolveDesktopServiceBearer } from "./desktopServiceCredential.ts";
import {
  bearerRejected,
  DesktopServiceBearerRenewal,
  renewalDue,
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
