import * as DateTime from "effect/DateTime";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  accountFingerprint,
  accountPoolKey,
  legacyAccountFingerprint,
  providerUsageSummary,
  simulatedProviderUsage,
  spentAccountKeys,
  withSimulatedUsage,
} from "./providerUsageSummary.ts";

const now = Date.parse("2026-10-20T13:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

function provider(over: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", email: " Anton@Example.com " },
    checkedAt: iso(now),
    version: null,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: iso(now - 60_000),
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 42,
          resetsAt: iso(now + 2 * 3600_000),
        },
      ],
    },
    ...over,
  };
}

describe("accountPoolKey", () => {
  it("falls back to the provider's own hashed account id, then to unknown", () => {
    const pooled = provider({
      auth: { status: "authenticated" },
      usageLimits: { checkedAt: iso(now), windows: [], quotaPoolId: "codex:sha256:abc" },
    } as Partial<ServerProvider>);
    expect(accountPoolKey(pooled)).toBe("claudeAgent:pool:codex:sha256:abc");
    expect(accountPoolKey(provider({ auth: { status: "authenticated" } }))).toBeNull();
  });

  it("never reads a credential fingerprint or a per-machine profile id", () => {
    const keyed = provider({
      auth: { status: "authenticated", profileId: "machine-local-client" },
      credentialFingerprint: "secret-derived",
    } as unknown as Partial<ServerProvider>);
    expect(accountPoolKey(keyed)).toBeNull();
  });
});

describe("accountPoolKey for providers that report no email", () => {
  const digest = (fill: string) => `copilot:sha256:${fill.repeat(64)}`;
  const reading = (extra: object) =>
    ({ checkedAt: iso(now), windows: [], ...extra }) as ServerProvider["usageLimits"];
  const copilot = (login: string | undefined, extra: object = {}) =>
    provider({
      driver: ProviderDriverKind.make("acpRegistry"),
      auth: { status: "authenticated", ...(login ? { login } : {}) },
      usageLimits: reading(extra),
    });

  it("pools Copilot by its login, whatever plan a reading names", () => {
    // One spent account read twice, once without its plan: the Usage page's
    // login and plan digest differs, and the two must still be one account.
    const withPlan = copilot(" Alex ", { subscriptionKey: digest("a") });
    const withoutPlan = copilot("alex", { subscriptionKey: digest("b") });
    expect(accountPoolKey(withPlan)).toBe("acpRegistry:login:alex");
    expect(accountPoolKey(withoutPlan)).toBe(accountPoolKey(withPlan));
    expect(accountPoolKey(copilot("alex"))).toBe(accountPoolKey(withPlan));
    expect(accountPoolKey(copilot("sam", { subscriptionKey: digest("a") }))).not.toBe(
      accountPoolKey(withPlan),
    );
    // A digest with no login names no one.
    expect(accountPoolKey(copilot(undefined, { subscriptionKey: digest("a") }))).toBeNull();
  });

  it("pools a key-billed plan by its key fingerprint", () => {
    const go = provider({
      driver: ProviderDriverKind.make("opencode"),
      auth: { status: "authenticated" },
      usageLimits: reading({ credentialFingerprint: "f".repeat(64) }),
    });
    expect(accountPoolKey(go)).toBe(`opencode:credential:${"f".repeat(64)}`);
  });

  it("keeps the email and the Codex pool id ahead of the later fallbacks", () => {
    const both = provider({
      auth: { status: "authenticated", email: " Anton@Example.com ", login: "anton" },
      usageLimits: reading({ credentialFingerprint: "f".repeat(64) }),
    });
    expect(accountPoolKey(both)).toBe("claudeAgent:anton@example.com");
    const pooled = provider({
      auth: { status: "authenticated", login: "anton" },
      usageLimits: reading({
        quotaPoolId: `codex:sha256:${"d".repeat(64)}`,
        credentialFingerprint: "f".repeat(64),
      }),
    });
    expect(accountPoolKey(pooled)).toBe(`claudeAgent:pool:codex:sha256:${"d".repeat(64)}`);
  });

  it("never gives an open model its home's login or key fingerprint", () => {
    const open = provider({
      auth: { status: "authenticated", login: "anton" },
      openModelPreset: "deepseek",
      usageLimits: reading({ credentialFingerprint: "f".repeat(64) }),
    } as Partial<ServerProvider>);
    expect(accountPoolKey(open)).toBeNull();
  });

  it("answers an older machine with only the keys it could compute", () => {
    // Email and the Codex pool id are what every released machine hashes.
    expect(legacyAccountFingerprint(provider())).toBe(
      accountFingerprint("claudeAgent:anton@example.com"),
    );
    expect(legacyAccountFingerprint(copilot("alex"))).toBeNull();
    const muse = provider({
      driver: ProviderDriverKind.make("muse"),
      auth: { status: "authenticated", email: "person@example.com" },
    });
    expect(accountPoolKey(muse)).toBe("muse:person@example.com");
    expect(legacyAccountFingerprint(muse)).toBeNull();
    // Antigravity's email is looked up from Google, which older machines never did.
    const antigravity = provider({
      driver: ProviderDriverKind.make("antigravity"),
      auth: { status: "authenticated", type: "oauth-personal", email: "Person@Example.com" },
    });
    expect(accountPoolKey(antigravity)).toBe("antigravity:person@example.com");
    expect(legacyAccountFingerprint(antigravity)).toBeNull();
  });

  it("tells an older machine only the spent accounts it compares, and names what has no key", () => {
    const claude = provider();
    const noEmail = provider({
      instanceId: ProviderInstanceId.make("claude_work"),
      auth: { status: "authenticated" },
    });
    const signedOut = provider({
      instanceId: ProviderInstanceId.make("claude_old"),
      auth: { status: "unauthenticated" },
    });
    const keys = spentAccountKeys([claude, copilot("alex"), noEmail, signedOut], now, {});
    const claudePool = accountFingerprint("claudeAgent:anton@example.com");
    expect([...keys.fingerprints].sort()).toEqual(
      [claudePool, accountFingerprint(accountPoolKey(copilot("alex"))!)].sort(),
    );
    // A Copilot login is a later key: an older machine would only misread it.
    expect(keys.legacyFingerprints).toEqual([claudePool]);
    // The Claude sign-in with no email is spent and unnamed; the signed-out one holds no account.
    expect(keys.unnamedDrivers).toEqual(["claudeAgent"]);
  });
});

describe("providerUsageSummary", () => {
  it("shares a salted hash, the fullest live window and when it resets", () => {
    const summary = providerUsageSummary(provider(), now, {});
    expect(summary).toEqual({
      accountFingerprint: accountFingerprint("claudeAgent:anton@example.com"),
      usedPercent: 42,
      resetsAt: iso(now + 2 * 3600_000),
      signedIn: true,
      observedAt: iso(now - 60_000),
    });
    expect(summary.accountFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(JSON.stringify(summary)).not.toContain("anton");
  });

  it("gives the same fingerprint on every machine signed in to one account", () => {
    const m4 = providerUsageSummary(provider(), now, {});
    const minis = providerUsageSummary(
      provider({ auth: { status: "authenticated", email: "anton@example.com" } }),
      now,
      {},
    );
    const other = providerUsageSummary(
      provider({ auth: { status: "authenticated", email: "anna@example.com" } }),
      now,
      {},
    );
    expect(minis.accountFingerprint).toBe(m4.accountFingerprint);
    expect(other.accountFingerprint).not.toBe(m4.accountFingerprint);
  });

  it("reports unknown usage when the provider has no reading", () => {
    const { usageLimits: _omit, ...rest } = provider();
    expect(providerUsageSummary(rest as ServerProvider, now, {})).toMatchObject({
      usedPercent: null,
      resetsAt: null,
      observedAt: null,
    });
    const unavailable = provider({
      usageLimits: { checkedAt: iso(now), windows: [], unavailable: true },
    } as unknown as Partial<ServerProvider>);
    expect(providerUsageSummary(unavailable, now, {}).usedPercent).toBeNull();
  });

  it("shares each quota group's fullest live window when every limit is model-scoped", () => {
    const group = (scope: string, bucket: string, usedPercent: number, resetIn?: number) => ({
      id: `${scope}/${bucket}`,
      kind: "weekly" as const,
      label: `${scope}: ${bucket}`,
      modelScope: scope,
      modelIds: [`${scope} model`],
      usedPercent,
      ...(resetIn === undefined ? {} : { resetsAt: iso(now + resetIn) }),
    });
    const summary = providerUsageSummary(
      provider({
        instanceId: ProviderInstanceId.make("antigravity"),
        driver: ProviderDriverKind.make("antigravity"),
        auth: { status: "authenticated" },
        usageLimits: {
          checkedAt: iso(now - 60_000),
          windows: [
            group("Sample A", "weekly", 27, 40 * 3_600_000),
            group("Sample A", "5-hour", 42, 3 * 3_600_000),
            group("Sample A", "expired", 99, -60_000),
            group("Sample B", "weekly", 0),
          ],
        },
      }),
      now,
      {},
    );
    expect(summary.usedPercent).toBeNull();
    expect(summary.observedAt).toBe(iso(now - 60_000));
    expect(summary.scopedUsage).toEqual([
      {
        scope: "Sample A",
        modelIds: ["Sample A model"],
        usedPercent: 42,
        resetsAt: iso(now + 3 * 3_600_000),
      },
      { scope: "Sample B", modelIds: ["Sample B model"], usedPercent: 0, resetsAt: null },
    ]);
  });

  it("marks a signed-out provider and a native denial", () => {
    expect(
      providerUsageSummary(provider({ auth: { status: "unauthenticated" } }), now, {}).signedIn,
    ).toBe(false);
    const denied = provider({
      usageLimits: { checkedAt: iso(now), windows: [], ordinaryUsageAllowed: false },
    } as Partial<ServerProvider>);
    expect(providerUsageSummary(denied, now, {}).limited).toBe(true);
  });

  it("reports simulated usage for two-server tests", () => {
    const env = { STUDIO_SIMULATE_PROVIDER_USAGE: "claudeAgent=97@pool-a, codex=?" };
    expect(simulatedProviderUsage(env).get("codex")).toEqual({ usedPercent: null, account: null });
    const summary = providerUsageSummary(provider(), now, env);
    expect(summary).toMatchObject({ usedPercent: 97, signedIn: true });
    expect(summary.accountFingerprint).toBe(accountFingerprint("claudeAgent:sim:pool-a"));
    expect(
      providerUsageSummary(provider(), now, { STUDIO_SIMULATE_PROVIDER_USAGE: "claudeAgent=100" })
        .limited,
    ).toBe(true);
  });

  it("gives the sweep the simulated usage as one stable session window", () => {
    const env = { STUDIO_SIMULATE_PROVIDER_USAGE: "claudeAgent=96@pool-a,codex=?" };
    const codex = provider({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
    });
    const [claude, unknown] = withSimulatedUsage([provider(), codex], now, env);
    expect(claude!.usageLimits?.windows).toEqual([
      expect.objectContaining({ kind: "session", usedPercent: 96 }),
    ]);
    const resetsAt = Date.parse(claude!.usageLimits!.windows[0]!.resetsAt!);
    expect(resetsAt - now).toBeGreaterThanOrEqual(5 * 3600_000);
    // The same window all through the block, so a thread moves once per window.
    const later = withSimulatedUsage([provider()], now + 60_000, env)[0]!;
    expect(later.usageLimits!.windows[0]!.resetsAt).toBe(claude!.usageLimits!.windows[0]!.resetsAt);
    expect(unknown).toBe(codex);
    const real = [provider()];
    expect(withSimulatedUsage(real, now, {})).toBe(real);
  });
});
