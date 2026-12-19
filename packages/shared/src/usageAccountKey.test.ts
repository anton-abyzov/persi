import { ProviderDriverKind, ProviderInstanceId } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isUnknownUsageAccountKey,
  unknownUsageAccountKey,
  usageAccountKey,
  usageAccountKeyDriver,
  usageAccountKeyName,
} from "./usageAccountKey.ts";

describe("usageAccountKeyDriver", () => {
  it("returns everything before the first colon", () => {
    expect(usageAccountKeyDriver("codex:credential:abc:def")).toBe("codex");
  });

  it("returns the whole key when it has no colon", () => {
    expect(usageAccountKeyDriver("codex")).toBe("codex");
  });
});

describe("usageAccountKeyName", () => {
  it("returns the login of a login key", () => {
    expect(usageAccountKeyName("claude:login:me")).toBe("me");
  });

  it("returns the email of an email key", () => {
    expect(usageAccountKeyName("codex:me@example.com")).toBe("me@example.com");
  });

  it("returns null for credential, instance and unknown keys", () => {
    expect(usageAccountKeyName("codex:credential:abc")).toBeNull();
    expect(usageAccountKeyName("codex:instance:codex")).toBeNull();
    expect(usageAccountKeyName("codex:unknown")).toBeNull();
  });

  it("returns null for an empty login", () => {
    expect(usageAccountKeyName("codex:login:")).toBeNull();
  });

  it("returns null for a rest without an @", () => {
    expect(usageAccountKeyName("codex:someone")).toBeNull();
  });
});

describe("unknownUsageAccountKey", () => {
  it("round-trips through isUnknownUsageAccountKey", () => {
    const key = unknownUsageAccountKey("codex");
    expect(key).toBe("codex:unknown");
    expect(isUnknownUsageAccountKey(key)).toBe(true);
    expect(isUnknownUsageAccountKey("codex:me@example.com")).toBe(false);
  });
});

describe("usageAccountKey", () => {
  it("falls back to the login, then the instance, when no email or limits name the account", () => {
    const base = {
      instanceId: ProviderInstanceId.make("copilot-work"),
      driver: ProviderDriverKind.make("copilot"),
    };
    expect(usageAccountKey({ ...base, auth: { login: " Octo-Cat " } })).toBe(
      "copilot:login:octo-cat",
    );
    expect(usageAccountKey({ ...base, auth: {} })).toBe("copilot:instance:copilot-work");
  });
});
