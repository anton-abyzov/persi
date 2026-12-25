import type {
  ModelSelection,
  ProviderOptionDescriptor,
  ServerProvider,
} from "@specweave-studio/contracts";

/**
 * What Claude Fast mode gives and what pays for it, shown wherever the switch
 * appears. On a subscription it is billed to usage credits, never to the
 * plan's included usage.
 */
export const CLAUDE_FAST_MODE_DESCRIPTION =
  "Up to 2.5x faster. Costs more per token and is paid from usage credits, not your plan. On a subscription, turn usage credits on first on the Usage page of your claude.ai settings.";

type FastProvider = Pick<ServerProvider, "instanceId" | "driver" | "models">;

const FAST_OPTION = "fastMode";

export function claudeFastDescriptor(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): Extract<ProviderOptionDescriptor, { readonly type: "boolean" }> | undefined {
  return descriptors?.find(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { readonly type: "boolean" }> =>
      descriptor.id === FAST_OPTION && descriptor.type === "boolean",
  );
}

/** Whether a Claude selection is saved with Fast mode on. */
export function claudeFastOn(selection: Pick<ModelSelection, "options">): boolean {
  return (
    selection.options?.some((option) => option.id === FAST_OPTION && option.value === true) === true
  );
}

/** `selection` with Fast mode on, or without the option: off is never saved. */
export function withClaudeFast<S extends ModelSelection>(selection: S, on: boolean): S {
  const others = (selection.options ?? []).filter((option) => option.id !== FAST_OPTION);
  if (on) return { ...selection, options: [...others, { id: FAST_OPTION, value: true }] };
  if (others.length === (selection.options ?? []).length) return selection;
  const { options: _options, ...rest } = selection;
  return (others.length === 0 ? rest : { ...rest, options: others }) as S;
}

function offersClaudeFast(
  selection: ModelSelection,
  providers: ReadonlyArray<FastProvider>,
): boolean {
  const provider = providers.find(({ instanceId }) => instanceId === selection.instanceId);
  return (
    provider?.driver === "claudeAgent" &&
    claudeFastDescriptor(
      provider.models.find(({ slug }) => slug === selection.model)?.capabilities?.optionDescriptors,
    ) !== undefined
  );
}

/** Drops a Fast mode saved for another release from a Claude model that does not offer it. */
export function fitClaudeFast<S extends ModelSelection>(
  selection: S,
  providers: ReadonlyArray<FastProvider>,
): S {
  if (!claudeFastOn(selection)) return selection;
  const provider = providers.find(({ instanceId }) => instanceId === selection.instanceId);
  if (provider?.driver !== "claudeAgent" || offersClaudeFast(selection, providers))
    return selection;
  return withClaudeFast(selection, false);
}

/**
 * The selection a thread starts on with the Fast mode of the track `row` it was
 * started from. A selection that names Fast either way keeps its own.
 */
export function withTrackEntryClaudeFast<S extends ModelSelection>(
  selection: S,
  row: Pick<ModelSelection, "options">,
  providers: ReadonlyArray<FastProvider>,
): S {
  if (!claudeFastOn(row)) return selection;
  if (selection.options?.some((option) => option.id === FAST_OPTION)) return selection;
  return offersClaudeFast(selection, providers) ? withClaudeFast(selection, true) : selection;
}

/**
 * `selection` without a Claude Fast mode it took from a track row or an earlier
 * routing pick, where nobody chose it for this run. Another provider's switch
 * of the same id is left as it is.
 */
export function withoutRowClaudeFast<S extends ModelSelection>(
  selection: S,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>,
): S {
  if (!claudeFastOn(selection)) return selection;
  const provider = providers.find(({ instanceId }) => instanceId === selection.instanceId);
  return provider?.driver === "claudeAgent" ? withClaudeFast(selection, false) : selection;
}

/**
 * The names of a Claude provider's models that offer Fast mode, for a `model`
 * of that provider that does not: what the options menu names instead of
 * leaving the section out. Undefined when the model offers Fast itself, is not
 * among `models`, is a custom model (the app cannot say what its vendor
 * offers), or no listed model offers it (an older CLI, another vendor's models
 * behind the Claude harness), so nothing is claimed that the rows do not show.
 * Custom and retired rows are never named: the picker may not list them.
 * It reads descriptors and never adds one: nothing here can turn Fast on.
 */
export function claudeFastElsewhere(
  models: FastProvider["models"],
  model: string | null | undefined,
): ReadonlyArray<string> | undefined {
  if (!model) return undefined;
  const own = models.find(({ slug, aliases }) => slug === model || aliases?.includes(model));
  if (!own || own.isCustom || claudeFastDescriptor(own.capabilities?.optionDescriptors))
    return undefined;
  const names = models
    .filter(
      (entry) =>
        !entry.isCustom &&
        entry.isLegacy !== true &&
        claudeFastDescriptor(entry.capabilities?.optionDescriptors),
    )
    .map(({ name }) => name);
  return names.length > 0 ? names : undefined;
}
