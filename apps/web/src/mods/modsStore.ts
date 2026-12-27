import { create } from "zustand";

import {
  MAX_MOD_COMMANDS,
  MAX_MOD_PANES,
  type ModNode,
  type ModSceneName,
  type ModStat,
} from "./protocol";

export interface ModCommand {
  readonly mod: string;
  readonly name: string;
  readonly description: string;
}

export interface ModPane {
  readonly mod: string;
  readonly id: string;
  readonly title: string;
  readonly tree: ModNode | null;
}

/** Calls into a mod's frame; set by the host for each running mod. */
export interface ModChannel {
  readonly runCommand: (name: string) => void;
  readonly press: (paneId: string, handler: number) => void;
  readonly pressStat: (handler: number) => void;
  readonly closePane: (paneId: string) => void;
}

interface ModsState {
  readonly commands: ReadonlyArray<ModCommand>;
  readonly status: Readonly<Record<string, string>>;
  readonly stats: Readonly<Record<string, ReadonlyArray<ModStat>>>;
  readonly scenes: Readonly<Record<string, ModSceneName>>;
  readonly panes: ReadonlyArray<ModPane>;
  readonly errors: Readonly<Record<string, string>>;
  readonly channels: Readonly<Record<string, ModChannel>>;
  /**
   * The title of the project each running project mod is shared by. A mod of
   * the machine or a starter has no entry. Set by the host from the machine's
   * list, never by the mod.
   */
  readonly projects: Readonly<Record<string, string>>;
  readonly attach: (mod: string, channel: ModChannel, project?: string) => void;
  /** A running mod's project was renamed: only what its origin says changes. */
  readonly setProject: (mod: string, project: string | undefined) => void;
  /** Drops everything a mod contributed, when it stops or reloads. */
  readonly detach: (mod: string) => void;
  readonly addCommand: (command: ModCommand) => void;
  readonly setStatus: (
    mod: string,
    text: string | null,
    stats: ReadonlyArray<ModStat> | null,
  ) => void;
  readonly setScene: (mod: string, scene: ModSceneName | null) => void;
  readonly openPane: (mod: string, id: string, title: string) => void;
  readonly setPaneTree: (mod: string, id: string, tree: ModNode | null) => void;
  readonly closePane: (mod: string, id: string) => void;
  /** Puts a pane last, which is the one the dialog shows. */
  readonly raisePane: (mod: string, id: string) => void;
  readonly setError: (mod: string, message: string | null) => void;
}

const without = <T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> => {
  const { [key]: _removed, ...rest } = record;
  return rest;
};

/** Where a running mod's pane comes from, in words: always the mod, and its project when it has one. */
export const modPaneOrigin = (mod: string, project: string | undefined): string =>
  project === undefined
    ? `From the ${mod} mod`
    : `From the ${mod} mod, shared by the project ${project}`;

export const useModsStore = create<ModsState>()((set) => ({
  commands: [],
  status: {},
  stats: {},
  scenes: {},
  panes: [],
  errors: {},
  channels: {},
  projects: {},
  attach: (mod, channel, project) =>
    set((state) => ({
      channels: { ...state.channels, [mod]: channel },
      projects:
        project === undefined
          ? without(state.projects, mod)
          : { ...state.projects, [mod]: project },
      errors: without(state.errors, mod),
    })),
  setProject: (mod, project) =>
    set((state) =>
      state.projects[mod] === project
        ? state
        : {
            projects:
              project === undefined
                ? without(state.projects, mod)
                : { ...state.projects, [mod]: project },
          },
    ),
  detach: (mod) =>
    set((state) => ({
      commands: state.commands.filter((command) => command.mod !== mod),
      status: without(state.status, mod),
      stats: without(state.stats, mod),
      scenes: without(state.scenes, mod),
      panes: state.panes.filter((pane) => pane.mod !== mod),
      channels: without(state.channels, mod),
      projects: without(state.projects, mod),
    })),
  addCommand: (command) =>
    set((state) => {
      const own = state.commands.filter((entry) => entry.mod === command.mod);
      const others = state.commands.filter(
        (entry) => entry.mod !== command.mod || entry.name !== command.name,
      );
      if (own.length >= MAX_MOD_COMMANDS && !own.some((entry) => entry.name === command.name)) {
        return state;
      }
      return { commands: [...others, command] };
    }),
  setStatus: (mod, text, stats) =>
    set((state) => ({
      status: text === null ? without(state.status, mod) : { ...state.status, [mod]: text },
      stats: stats === null ? without(state.stats, mod) : { ...state.stats, [mod]: stats },
    })),
  setScene: (mod, scene) =>
    set((state) => ({
      scenes: scene === null ? without(state.scenes, mod) : { ...state.scenes, [mod]: scene },
    })),
  openPane: (mod, id, title) =>
    set((state) => {
      const existing = state.panes.find((pane) => pane.mod === mod && pane.id === id);
      if (existing) {
        return {
          panes: state.panes.map((pane) => (pane === existing ? { ...pane, title } : pane)),
        };
      }
      if (state.panes.filter((pane) => pane.mod === mod).length >= MAX_MOD_PANES) return state;
      return { panes: [...state.panes, { mod, id, title, tree: null }] };
    }),
  setPaneTree: (mod, id, tree) =>
    set((state) => ({
      panes: state.panes.map((pane) =>
        pane.mod === mod && pane.id === id ? { ...pane, tree } : pane,
      ),
    })),
  closePane: (mod, id) =>
    set((state) => ({
      panes: state.panes.filter((pane) => pane.mod !== mod || pane.id !== id),
    })),
  raisePane: (mod, id) =>
    set((state) => {
      const pane = state.panes.find((entry) => entry.mod === mod && entry.id === id);
      if (pane === undefined || state.panes.at(-1) === pane) return state;
      return { panes: [...state.panes.filter((entry) => entry !== pane), pane] };
    }),
  setError: (mod, message) =>
    set((state) => ({
      errors: message === null ? without(state.errors, mod) : { ...state.errors, [mod]: message },
    })),
}));
