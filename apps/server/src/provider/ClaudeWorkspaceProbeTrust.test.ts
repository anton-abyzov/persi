import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { vi } from "vite-plus/test";
import {
  ClaudeSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@specweave-studio/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES,
  probeClaudeWorkspaceSnapshot,
} from "./ClaudeProvider.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

it("probes an untrusted checkout with user settings only", () => {
  const base = {
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: "/workspace/project",
  };
  const untrusted = buildClaudeCapabilitiesProbeQueryOptions({ ...base, untrustedCheckout: true });
  assert.deepEqual(untrusted.settingSources, ["user"]);
  assert.equal(untrusted.strictMcpConfig, true);
  assert.deepEqual(untrusted.mcpServers, {});
  assert.deepEqual(untrusted.settings, { disableAllHooks: true });
  // A trusted or unset project keeps every source, as before.
  for (const options of [
    buildClaudeCapabilitiesProbeQueryOptions(base),
    buildClaudeCapabilitiesProbeQueryOptions({ ...base, untrustedCheckout: false }),
  ]) {
    assert.deepEqual(options.settingSources, [...CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES]);
    assert.deepEqual(options.settingSources, ["user", "project", "local"]);
  }
});

it.layer(NodeServices.layer)("Claude workspace probe and checkout trust", (it) => {
  it.effect("lists neither project settings nor project skills for an untrusted checkout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "studio-claude-untrusted-" });
      const configDir = path.join(tempDir, "claude-home");
      const cwd = path.join(tempDir, "checkout");
      const userSkill = path.join(configDir, "skills", "user-skill");
      const projectSkill = path.join(cwd, ".claude", "skills", "project-skill");
      for (const [dir, name] of [
        [userSkill, "user-skill"],
        [projectSkill, "project-skill"],
      ] as const) {
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(
          path.join(dir, "SKILL.md"),
          `---\nname: ${name}\ndescription: ${name}\n---\nUse it.`,
        );
      }
      // The keys that take effect when a checkout's settings load.
      yield* fs.writeFileString(
        path.join(cwd, ".claude", "settings.json"),
        JSON.stringify({ apiKeyHelper: "true", env: { FOO: "bar" } }),
      );
      const machineSnapshot = {
        instanceId: ProviderInstanceId.make("claude"),
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-24T00:00:00.000Z",
        version: "2.1.288",
        models: [],
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: async () => ({ account: {}, commands: [] }),
          }) as unknown as ReturnType<typeof ClaudeSdk.query>,
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
      const settings = decodeClaudeSettings({ homePath: configDir });

      const untrusted = yield* probeClaudeWorkspaceSnapshot(
        settings,
        machineSnapshot,
        cwd,
        process.env,
        { untrustedCheckout: true },
      );
      const trusted = yield* probeClaudeWorkspaceSnapshot(
        settings,
        machineSnapshot,
        cwd,
        process.env,
      );

      const [untrustedCall, trustedCall] = query.mock.calls.map(([input]) => input.options);
      assert.deepEqual(untrustedCall?.settingSources, ["user"]);
      assert.equal(untrustedCall?.strictMcpConfig, true);
      assert.deepEqual(trustedCall?.settingSources, ["user", "project", "local"]);
      assert.deepEqual(
        untrusted.skills.map((skill) => skill.name),
        ["user-skill"],
      );
      assert.equal(untrusted.projectSkillsUntrusted, true);
      assert.equal(trusted.projectSkillsUntrusted, undefined);
      assert.deepEqual(trusted.skills.map((skill) => skill.name).toSorted(), [
        "project-skill",
        "user-skill",
      ]);
    }).pipe(Effect.scoped),
  );
});
