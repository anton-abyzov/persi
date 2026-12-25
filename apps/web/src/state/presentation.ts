import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@specweave-studio/client-runtime/connection";
import {
  createEnvironmentFactsAtoms,
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
  type EnvironmentFacts,
  type ServerConfigFacts,
} from "@specweave-studio/client-runtime/state/presentation";
import type { EnvironmentId } from "@specweave-studio/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { serverEnvironment } from "./server";

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const environmentSummaries = createEnvironmentSummaryAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationAtom: environmentPresentations.presentationAtom,
});

export const environmentFacts = createEnvironmentFactsAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationAtom: environmentPresentations.presentationAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

/**
 * For a component that does not read provider status: it keeps the same objects,
 * and does not render, while only provider checks, usage or sign-ins move.
 */
export interface WithoutProviders {
  readonly providers: false;
}

const EMPTY_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<EnvironmentPresentation | null>(null).pipe(
  Atom.withLabel("web-environment-presentation:empty"),
);

interface Presented<Presentation> {
  readonly isReady: boolean;
  readonly presentation: Presentation | null;
}
export function useEnvironmentPresentation(
  environmentId: EnvironmentId | null,
): Presented<EnvironmentPresentation>;
export function useEnvironmentPresentation(
  environmentId: EnvironmentId | null,
  options: WithoutProviders,
): Presented<EnvironmentFacts>;
export function useEnvironmentPresentation(
  environmentId: EnvironmentId | null,
  options?: WithoutProviders,
): Presented<EnvironmentPresentation | EnvironmentFacts>;
export function useEnvironmentPresentation(
  environmentId: EnvironmentId | null,
  options?: WithoutProviders,
): Presented<EnvironmentPresentation | EnvironmentFacts> {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const source: Atom.Atom<EnvironmentPresentation | EnvironmentFacts | null> =
    environmentId === null
      ? EMPTY_ENVIRONMENT_PRESENTATION_ATOM
      : options === undefined
        ? environmentPresentations.presentationAtom(environmentId)
        : environmentFacts.factsAtom(environmentId);
  const presentation = useAtomValue(source);
  return {
    isReady: catalog.isReady,
    presentation,
  };
}

/** One machine's config without its provider status (`WithoutProviders`). */
export function useServerConfigFacts(
  environmentId: EnvironmentId | null,
): ServerConfigFacts | null {
  return useAtomValue(environmentFacts.configFactsAtom(environmentId));
}
