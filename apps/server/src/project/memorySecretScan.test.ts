import { describe, expect, it } from "@effect/vitest";

import { containsMemorySecret } from "./memorySecretScan.ts";

// Token-shaped fixtures are assembled at runtime so repository secret scanners
// do not mistake this test file for a leaked credential.
const fakeToken = (prefix: string, unit: string, times: number) => prefix + unit.repeat(times);

// Built at run time so secret scanners never see a key header in the source.
const keyHeader = (kind: string) => ["-----BEGIN", kind, "PRIVATE", "KEY-----"].join(" ");

describe("containsMemorySecret: JSON / YAML secret fields", () => {
  const jsonCases: ReadonlyArray<readonly [string, string]> = [
    ["camelCase refreshToken", `{"refreshToken": "Rt9xQ2mVb7LpZ4kW8nJd"}`],
    ["camelCase clientSecret", `{ "clientSecret": "Cs4fG8hK2lM6nP0qR3tV" }`],
    ["kebab api-key", `{"api-key": "ak_7Hd92KfLq0Zx3Vb8"}`],
    ["snake client_secret", `{"client_secret": "x9Fq2Lr7Tz4Wp8Hm"}`],
    ["snake refresh_token", `{"refresh_token":"1a2b3c4d5e6f7g8h9i0j"}`],
    ["snake access_token minified", `{"user":"me","access_token":"AcT0ken5Value99xyz"}`],
    ["camelCase apiKey with =", `apiKey = "k3yV4lu3W1thD1g1ts"`],
    ["single-quoted privateKey", `privateKey: 'Pk8sD7fG6hJ5kL4zX3'`],
    ["prefixed key name", `{"stripe_api_key": "rk9Ab8Cd7Ef6Gh5Ij4"}`],
    ["password with realistic value", `{"password": "Tr0ub4dor&3xyzQ"}`],
  ];

  for (const [label, content] of jsonCases) {
    it(`flags ${label}`, () => {
      expect(containsMemorySecret(content)).toBe(true);
    });
  }

  const yamlCases: ReadonlyArray<readonly [string, string]> = [
    ["camelCase refreshToken", "auth:\n  refreshToken: Rt9xQ2mVb7LpZ4kW8nJd\n"],
    ["camelCase clientSecret", "oauth:\n  clientSecret: Cs4fG8hK2lM6nP0qR3tV"],
    ["kebab api-key", "api-key: ak7Hd92KfLq0Zx3Vb8"],
    ["snake client_secret", "client_secret: x9Fq2Lr7Tz4Wp8Hm"],
    ["quoted YAML value", 'access_token: "AcT0ken5Value99xyz"'],
    ["upper-case YAML key", "API_KEY: Zq81Lm72Np63Ok54"],
    ["value followed by comment", "secret_key: s3cr3tK3yV4lu3 # rotate monthly"],
    ["secret on a later line", "# Notes\n\nSome prose first.\n\nid_token: eyJ0eXAi0iJKV1Qi"],
  ];

  for (const [label, content] of yamlCases) {
    it(`flags YAML ${label}`, () => {
      expect(containsMemorySecret(content)).toBe(true);
    });
  }

  // Memory files are Markdown: a secret written as a list item is caught too.
  const listItemCases: ReadonlyArray<readonly [string, string]> = [
    ["YAML list item refreshToken", "tokens:\n  - refreshToken: Rt9xQ2mVb7LpZ4kW8nJd\n"],
    ["Markdown dash bullet api_key", "## Deploy notes\n\n- api_key: ak7Hd92KfLq0Zx3Vb8\n"],
    ["Markdown star bullet client_secret", "* client_secret: x9Fq2Lr7Tz4Wp8Hm"],
  ];

  for (const [label, content] of listItemCases) {
    it(`flags ${label}`, () => {
      expect(containsMemorySecret(content)).toBe(true);
    });
  }

  // An unquoted `key = value` (INI / TOML style) in lower or kebab case.
  it("flags unquoted INI-style api-key = value", () => {
    expect(containsMemorySecret("[service]\napi-key = ak7Hd92KfLq0Zx3Vb8\n")).toBe(true);
  });

  it("flags URL query-string credential parameters", () => {
    expect(
      containsMemorySecret("https://example.com/callback?access_token=AcT0ken5Value99xyz123"),
    ).toBe(true);
    expect(containsMemorySecret("https://example.com/file?id=42&sig=a9b8c7d6e5f4a3b2c1d0")).toBe(
      true,
    );
  });
});

describe("containsMemorySecret: large input", () => {
  it("scans a long run of key characters quickly", () => {
    const started = performance.now();
    expect(containsMemorySecret(`${"a_".repeat(50_000)}\n`.repeat(4))).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("containsMemorySecret: prose and short values stay shared", () => {
  const safeCases: ReadonlyArray<readonly [string, string]> = [
    ["password reminder prose", "password: ask Anna tomorrow"],
    ["password manager mention", "Password: use 1Password"],
    ["password manager vault note", "password: see the 1Password vault"],
    ["quoted prose value", `{"password": "ask Anna tomorrow"}`],
    ["short quoted value", `{"api_key": "abc123"}`],
    ["short YAML value", "client_secret: x9Fq2Lr"],
    ["11-char value just under the threshold", `{"refreshToken": "abc12345678"}`],
    ["long letters-only value", `{"clientSecret": "placeholderplaceholder"}`],
    ["long digits-only value", "api_key: 123456789012345"],
    ["placeholder", `{"apiKey": "<your-api-key-here>"}`],
    ["key name inside a sentence", "Remember to rotate the refresh token every 90 days."],
    ["key name without a value", "The clientSecret field lives in the vault."],
    ["similar but unrelated key", `{"passwordHint": "f1rst-pet-name-2019"}`],
    ["plain markdown memory", "# Preferences\n\n- Prefers dark mode\n- Ships on Fridays\n"],
    ["empty content", ""],
  ];

  for (const [label, content] of safeCases) {
    it(`does not flag ${label}`, () => {
      expect(containsMemorySecret(content)).toBe(false);
    });
  }
});

describe("containsMemorySecret: env-style assignments", () => {
  it("flags upper-case env secrets", () => {
    expect(containsMemorySecret("DATABASE_PASSWORD=hunter2hunter2")).toBe(true);
    expect(containsMemorySecret('export GITHUB_TOKEN="abcdefgh12"')).toBe(true);
    expect(containsMemorySecret("  STRIPE_SECRET_KEY = 'whsec1234abcd'")).toBe(true);
    expect(containsMemorySecret("notes\nAWS_ACCESS_KEY_ID=ABCDEFGH12345678\n")).toBe(true);
    expect(containsMemorySecret("OPENAI_API_KEY=placeholder-value")).toBe(true);
  });

  it("does not flag short env values or non-secret names", () => {
    expect(containsMemorySecret("API_TOKEN=short")).toBe(false);
    expect(containsMemorySecret("NODE_ENV=production")).toBe(false);
    expect(containsMemorySecret("PORT=3000")).toBe(false);
  });
});

describe("containsMemorySecret: provider token prefixes", () => {
  const providerCases: ReadonlyArray<readonly [string, string]> = [
    ["private key block", `${keyHeader("OPENSSH")}\nb3BlbnNzaC1rZXk\n`],
    ["RSA private key block", keyHeader("RSA")],
    ["OpenAI project key", fakeToken("sk-", "proj-", 1) + "a1B2c3D4".repeat(4)],
    ["Anthropic key", fakeToken("sk-ant-", "a1B2c3D4", 4)],
    ["GitHub classic token", fakeToken("gh" + "p_", "a1B2", 9)],
    ["GitHub fine-grained token", fakeToken("github" + "_pat_", "a1B2", 8)],
    ["Slack bot token", fakeToken("xo" + "xb-", "12345-", 3)],
    ["Slack refresh token", fakeToken("xo" + "xe-", "12345-", 3)],
    ["Google API key", fakeToken("AI" + "za", "Sy1B2c3D4e", 4)],
    ["AWS access key id", fakeToken("AK" + "IA", "ABCD2345", 2)],
    ["Google OAuth access token", fakeToken("ya" + "29.", "a1B2c3D4", 4)],
    ["Google OAuth refresh token", fakeToken("1/" + "/", "0gA1b2C3d4", 3)],
    ["Bearer header", "Authorization: Bearer " + "eyJhbGciOiJIUzI1NiJ9".repeat(2)],
  ];

  for (const [label, token] of providerCases) {
    it(`flags ${label} embedded in prose`, () => {
      expect(containsMemorySecret(`Use this for deploys: ${token} (do not share)`)).toBe(true);
    });
  }

  it("does not flag short look-alikes", () => {
    expect(containsMemorySecret("sk-short")).toBe(false);
    expect(containsMemorySecret("ghp_abc")).toBe(false);
    expect(containsMemorySecret("Bearer token goes in the header")).toBe(false);
    expect(containsMemorySecret("Task-ask-the-team")).toBe(false);
  });
});

describe("containsMemorySecret: formats the first scan missed (1448 AC-06)", () => {
  const telegram = `${"12345678"}90:${"AAbbCCdd12".repeat(3)}EEfgh`;
  const letters = "QwErTyUiOpAsDfGhJkLzXcVbNm";
  const missed: ReadonlyArray<readonly [string, string]> = [
    ["a bare token field", `{"token": "Rt9xQ2mVb7LpZ4kW8nJd"}`],
    ["a bare secret field", `{"secret": "Cs4fG8hK2lM6nP0qR3tV"}`],
    ["a Telegram bot token under a key", `bot_token: ${telegram}`],
    ["a Telegram bot token in prose", `The bot uses ${telegram} for now.`],
    ["a webhook secret", "webhook_secret: Wh7sK2lM9pQ4rT6v"],
    ["a signing secret as a list item", "- signing-secret: 8f742231b10e88887520"],
    ["a passphrase", "passphrase: Tr0ub4dor3xyzQ"],
    ["a key name with a space", "api key: ak7Hd92KfLq0Zx3Vb8"],
    ["a bold key name", "- **API key:** ak7Hd92KfLq0Zx3Vb8"],
    ["a table cell", "| Service | API key |\n|---|---|\n| api key | ak7Hd92KfLq0Zx3Vb8 |"],
    ["a value in backticks", "Password: `Tr0ub4dor3xyzQ`"],
    ["a letters-only refresh token in mixed case", `refresh_token: ${letters}`],
    ["a letters-only quoted token", `{"access_token": "${letters}"}`],
    ["a service before the key name", "OpenAI api key: ak7Hd92KfLq0Zx3Vb8"],
    ["a quoted key with a service", `{"OpenAI api key": "ak7Hd92KfLq0Zx3Vb8"}`],
    ["a compact table row", "|token|ak7Hd92KfLq0Zx3Vb8|"],
    ["a table row with a service", "| Database password | Tr0ub4dor3xyzQ |"],
    ["a password with a hash sign", "password: Tr0ub4#dor3xyzQ"],
    ["a password in a database URL", "postgres://app:s3cretPass@db.example.com:5432/app"],
    ["a letters-only password in a URL", "mongodb+srv://app:hunterhunter@cluster.example.net/x"],
  ];
  it.each(missed)("flags %s", (_label, content) => {
    expect(containsMemorySecret(content)).toBe(true);
  });

  const safe: ReadonlyArray<readonly [string, string]> = [
    ["a token budget", "Token budget: 200000 per day"],
    ["a word after token", "token: internationalization"],
    ["prose about a secret", "The secret: start before breakfast and keep going"],
    ["a table without a value", "| API key | in the vault |\n| Password | ask Anna |"],
    ["a URL with a user and no password", "ssh://git@github.com/example/repository.git"],
    ["a URL with a port", "http://localhost:3000/settings"],
    ["a port and an address in a query", "https://example.com:8080?email=reader@example.org"],
    ["a port and an address in a fragment", "https://example.com:8080#reader@example.org"],
    ["a placeholder password in a URL", "postgres://user:<password>@localhost:5432/app"],
    ["a variable in a URL", `postgres://user:${"$"}{DB_PASSWORD}@localhost:5432/app`],
    ["a time range", "Meeting 10:30-11:45, room 12345678"],
    ["a hash of a commit", "Fixed in 4f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39"],
  ];
  it.each(safe)("does not flag %s", (_label, content) => {
    expect(containsMemorySecret(content)).toBe(false);
  });

  // A pattern that backtracks on these runs past the test's own time limit.
  it.each(["token ", "api key: ", "://a:", "| secret ", "12345678:", "**secret", "a://b:c"])(
    "finishes a long line of %s",
    (unit) => {
      expect(containsMemorySecret(unit.repeat(40_000))).toBe(false);
    },
  );
});
