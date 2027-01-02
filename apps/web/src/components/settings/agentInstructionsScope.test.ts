import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  requiredScopesForServerSettingsPatch,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@specweave-studio/contracts";
import { applyServerSettingsPatch } from "@specweave-studio/shared/serverSettings";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  agentInstructionPreviews,
  instructionValuesAreMixed,
} from "./agentInstructionsSettings.logic";
import {
  persistScopedSettingsPatch,
  planScopedSettingsPatch,
  resolveScopedSettingsTargets,
  selectScopedSettingsEnvironments,
} from "./scopedSettings";
import { effectiveSettingsSearch } from "./settingsPageScope";
import { resolveSettingsScope } from "./settingsScope";

function makeEnvironment(
  id: string,
  options: {
    readonly connected?: boolean;
    readonly settings?: Partial<ServerSettings>;
  } = {},
) {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    connection: {
      phase: options.connected === false ? ("offline" as const) : ("connected" as const),
    },
    serverConfig: {
      settings: { ...DEFAULT_SERVER_SETTINGS, ...options.settings },
      environment: {
        capabilities: { projectSettingsOverrides: true },
      },
    },
  };
}

describe("per-machine agentInstructions targeting and isolation", () => {
  const projectId = ProjectId.make("project-1");
  const m4 = makeEnvironment("m4", {
    settings: {
      agentInstructions: "M4 local rules.",
      responseStyle: "detailed",
      claudeWorkflowMode: "automatic",
      projectSettingsOverrides: {
        [projectId]: { agentInstructions: "Project-specific M4 addition." },
      },
    },
  });
  const m5 = makeEnvironment("m5", {
    settings: {
      agentInstructions: "M5 local rules.",
      responseStyle: "concise",
      claudeWorkflowMode: "on-request",
    },
  });
  const offline = makeEnvironment("linux-mini", {
    connected: false,
    settings: { agentInstructions: "Offline machine rules." },
  });
  const environments = [m4, m5, offline];

  it("isolates reads and writes to the single picked machine without touching others", async () => {
    const pageSearch = effectiveSettingsSearch("/settings/agents", {
      project: "specweave",
      machine: m4.environmentId,
      checkout: "m4:/repo",
    });
    expect(pageSearch).toEqual({ machine: m4.environmentId });

    const scope = resolveSettingsScope(pageSearch, [], environments);
    expect(scope).toMatchObject({
      kind: "environment",
      environmentId: m4.environmentId,
      environmentIds: [m4.environmentId],
    });

    const selected = selectScopedSettingsEnvironments(scope, environments, m5.environmentId);
    expect(selected.connectedEnvironments).toEqual([m4]);
    const targets = resolveScopedSettingsTargets(scope, selected.connectedEnvironments);
    const previews = agentInstructionPreviews(targets, selected.connectedEnvironments);
    expect(instructionValuesAreMixed(previews)).toBe(false);
    expect(previews).toHaveLength(1);
    expect(previews[0]!.editableInstructions).toBe("M4 local rules.");

    const plan = planScopedSettingsPatch(scope, selected.environments, {
      agentInstructions: "M4 updated rules.",
    });
    expect(plan.unavailableReason).toBeNull();
    expect(plan.hasClientWrite).toBe(false);
    expect(plan.serverWrites).toEqual([
      {
        environmentId: m4.environmentId,
        label: m4.label,
        patch: { agentInstructions: "M4 updated rules." },
      },
    ]);

    const stored = new Map<EnvironmentId, ServerSettings>(
      environments.map((env) => [env.environmentId, env.serverConfig.settings]),
    );
    const persistServer = vi.fn(
      async (input: { environmentId: EnvironmentId; input: { patch: ServerSettingsPatch } }) => {
        expect(requiredScopesForServerSettingsPatch(input.input.patch)).toEqual([
          AuthSettingsWriteScope,
        ]);
        const current = stored.get(input.environmentId)!;
        stored.set(input.environmentId, applyServerSettingsPatch(current, input.input.patch));
        return { _tag: "Success" as const };
      },
    );
    const persistClient = vi.fn();

    const result = await persistScopedSettingsPatch(plan, persistServer, persistClient);
    expect(result).toEqual({ failedEnvironments: [], savedEnvironmentCount: 1 });
    expect(persistServer).toHaveBeenCalledTimes(1);
    expect(persistClient).not.toHaveBeenCalled();

    // Targeted machine updates only agentInstructions and preserves other settings + project overrides.
    const nextM4 = stored.get(m4.environmentId)!;
    expect(nextM4.agentInstructions).toBe("M4 updated rules.");
    expect(nextM4.responseStyle).toBe("detailed");
    expect(nextM4.claudeWorkflowMode).toBe("automatic");
    expect(nextM4.projectSettingsOverrides[projectId]?.agentInstructions).toBe(
      "Project-specific M4 addition.",
    );

    // Other connected and offline machines remain untouched.
    expect(stored.get(m5.environmentId)).toEqual(m5.serverConfig.settings);
    expect(stored.get(offline.environmentId)).toEqual(offline.serverConfig.settings);
  });

  it("refuses writes for unknown or offline machine query parameters without broadening scope", () => {
    const unknownSearch = effectiveSettingsSearch("/settings/agents", {
      machine: "nonexistent-host",
    });
    const unknownScope = resolveSettingsScope(unknownSearch, [], environments);
    expect(unknownScope.kind).toBe("unavailable");
    const unknownPlan = planScopedSettingsPatch(unknownScope, environments, {
      agentInstructions: "Should never broadcast.",
    });
    expect(unknownPlan.serverWrites).toEqual([]);
    expect(unknownPlan.unavailableReason).toBe("This environment is no longer available.");

    const offlineSearch = effectiveSettingsSearch("/settings/agents", {
      machine: offline.environmentId,
    });
    const offlineScope = resolveSettingsScope(offlineSearch, [], environments);
    expect(offlineScope.kind).toBe("environment");
    const offlinePlan = planScopedSettingsPatch(offlineScope, environments, {
      agentInstructions: "Should not write while offline.",
    });
    expect(offlinePlan.serverWrites).toEqual([]);
    expect(offlinePlan.unavailableReason).toBe("Connect linux-mini to save this setting.");
  });
});
