import type { ProviderOptionSelection } from "@specweave-studio/contracts";
import {
  isEffortSelection,
  isLongRunningEffortSelection,
  withoutLongRunningEffortOptions,
} from "@specweave-studio/shared/effortLevel";
import { appAtomRegistry } from "./atom-registry";
import {
  modelOptionMemoryAtom,
  schedulePersistComposerState,
  type ModelOptionMemoryState,
} from "./use-composer-drafts";

/** Cross-thread memory of each model's last explicit option selection. */
function recordModelOptionsInState(
  state: ModelOptionMemoryState,
  instanceId: string,
  model: string,
  picked: ReadonlyArray<ProviderOptionSelection>,
): ModelOptionMemoryState {
  // A long-running effort stays with the thread that chose it.
  const kept = withoutLongRunningEffortOptions(picked);
  // What is remembered keeps the effort it had before the long-running one, as on the web;
  // every other option is remembered as picked, so one turned off (Fast) is forgotten.
  const before =
    kept.length === picked.length
      ? []
      : withoutLongRunningEffortOptions(state[instanceId]?.[model] ?? []).filter(
          (option) => isEffortSelection(option) && !kept.some((other) => other.id === option.id),
        );
  const options = [...kept, ...before];
  if (options.length === 0) {
    if (picked.length === 0 || state[instanceId]?.[model] === undefined) return state;
    const { [model]: _forgotten, ...rest } = state[instanceId] ?? {};
    return { ...state, [instanceId]: rest };
  }
  return {
    ...state,
    [instanceId]: {
      ...(state[instanceId] ?? {}),
      [model]: options,
    },
  };
}

/** Pure lookup; `undefined` means "no memory, fall back to descriptor defaults". */
function lookupModelOptionsInState(
  state: ModelOptionMemoryState,
  instanceId: string,
  model: string,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  // Memory saved before the long-running level stayed per thread may hold only that level.
  const options = withoutLongRunningEffortOptions(state[instanceId]?.[model] ?? []);
  return options.length > 0 ? options : undefined;
}

/** Records an explicitly chosen option set for one instance and model. */
export function rememberModelOptions(
  instanceId: string,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection>,
): void {
  if (options.length === 0) {
    return;
  }
  const current = appAtomRegistry.get(modelOptionMemoryAtom);
  const next = recordModelOptionsInState(current, String(instanceId), model, options);
  if (next !== current) {
    appAtomRegistry.set(modelOptionMemoryAtom, next);
    schedulePersistComposerState();
  }
}

export function rememberedModelOptions(
  instanceId: string,
  model: string,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  return lookupModelOptionsInState(
    appAtomRegistry.get(modelOptionMemoryAtom),
    String(instanceId),
    model,
  );
}

/**
 * Restores a remembered option set for a freshly picked selection, keeping the
 * incoming selections when nothing is remembered or they already match.
 */
export function withRememberedModelOptions<
  T extends {
    readonly instanceId: string;
    readonly model: string;
    readonly options?: ReadonlyArray<ProviderOptionSelection>;
  },
>(selection: T): T {
  const remembered = rememberedModelOptions(selection.instanceId, selection.model);
  if (
    remembered === undefined ||
    // A long-running effort picked for this thread is its own choice, not memory to restore over.
    selection.options?.some(isLongRunningEffortSelection) === true ||
    JSON.stringify(remembered) === JSON.stringify(selection.options ?? [])
  ) {
    return selection;
  }
  return { ...selection, options: remembered };
}
