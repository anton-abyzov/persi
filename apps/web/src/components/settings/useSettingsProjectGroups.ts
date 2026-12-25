import type { EnvironmentId } from "@specweave-studio/contracts";

import { getClientSettingsSnapshot, useClientSettings } from "../../hooks/useSettings";
import { selectProjectGroupingSettings, type ProjectGroupingSettings } from "../../logicalProject";
import {
  buildSidebarProjectSnapshots,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import {
  readMachinePlaces,
  readPrimaryEnvironmentId,
  useMachinePlaces,
  usePrimaryEnvironmentId,
  type MachinePlace,
} from "../../state/environments";
import { readProjects, useProjects } from "../../state/entities";
import {
  readMachineNameSources,
  shownMachineName,
  useMachineNameSources,
  type MachineNameSources,
} from "../../studio/machineNickname";

type ProjectGroups = ReadonlyArray<SidebarProjectSnapshot>;

let latest: { readonly inputs: ReadonlyArray<unknown>; readonly groups: ProjectGroups } | null =
  null;

/**
 * The groups for these inputs, built once for every reader: about 30 components read the
 * same list, and each used to build its own. Every input keeps its identity while its
 * content does, so one kept result is enough.
 */
function projectGroupsOf(
  projects: ReturnType<typeof useProjects>,
  names: MachineNameSources,
  settings: ProjectGroupingSettings,
  primaryEnvironmentId: EnvironmentId | null,
  machines: ReadonlyArray<MachinePlace>,
): ProjectGroups {
  const inputs = [
    projects,
    names,
    settings.sidebarProjectGroupingMode,
    settings.sidebarProjectGroupingOverrides,
    primaryEnvironmentId,
    machines,
  ];
  if (latest !== null && inputs.every((input, index) => input === latest!.inputs[index])) {
    return latest.groups;
  }
  const byId = new Map(machines.map((machine) => [machine.environmentId, machine]));
  const groups = buildSidebarProjectSnapshots({
    projects,
    settings,
    primaryEnvironmentId,
    resolveEnvironmentLabel: (id) => {
      const machine = byId.get(id);
      return machine === undefined ? null : shownMachineName(names, id, machine.label);
    },
    isDesktopLocalEnvironment: (id) => byId.get(id)?.desktopLocal === true,
    isWslEnvironment: (id) => byId.get(id)?.wsl === true,
  }).sort((a, b) => a.displayName.localeCompare(b.displayName));
  latest = { inputs, groups };
  return groups;
}

/**
 * Settings uses the same logical projects as the sidebar, sorted by display name.
 * Each member names its machine by the short name the person gave it ("M4"), so
 * every list built from these groups names machines the same way.
 */
export function useSettingsProjectGroups(): ProjectGroups {
  const projects = useProjects();
  const names = useMachineNameSources();
  const settings = useClientSettings(selectProjectGroupingSettings);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const machines = useMachinePlaces();
  return projectGroupsOf(projects, names, settings, primaryEnvironmentId, machines);
}

/** The groups as they are now, for code that runs on a click and need not render with them. */
export function readSettingsProjectGroups(): ProjectGroups {
  return projectGroupsOf(
    readProjects(),
    readMachineNameSources(),
    selectProjectGroupingSettings(getClientSettingsSnapshot()),
    readPrimaryEnvironmentId(),
    readMachinePlaces(),
  );
}
