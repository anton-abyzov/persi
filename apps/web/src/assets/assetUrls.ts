import { useAtomValue } from "@effect/atom-react";
import {
  type AssetUrlState,
  assetUrlStateFromResult,
  EMPTY_ASSET_URL_ATOM,
  resolveAssetUrl,
} from "@specweave-studio/client-runtime/state/assets";
import { squashAtomCommandFailure } from "@specweave-studio/client-runtime/state/runtime";
import {
  type AssetResource,
  type AssetVariant,
  assetResourceReadsHostFiles,
  type EnvironmentId,
} from "@specweave-studio/contracts";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useEffect, useMemo, useRef } from "react";

import { assetEnvironment } from "~/state/assets";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { usePreparedConnection } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

export {
  isTransientAssetFailure,
  resolveAssetUrl,
  type AssetUrlState,
} from "@specweave-studio/client-runtime/state/assets";

const assetUrlInput = (resource: AssetResource, variant: AssetVariant | undefined) =>
  variant === undefined ? { resource } : { resource, variant };

const REFRESH_QUERY = { reportFailure: false, refresh: true } as const;

export function useAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  /** A downscaled copy of an image, for inline previews; the server serves the original where it cannot resize. */
  variant?: AssetVariant,
): AssetUrlState {
  const fileAccess = useFilesystemReadAccess(environmentId);
  const canReadResource =
    fileAccess.canReadFiles || resource === null || !assetResourceReadsHostFiles(resource);
  const preparedConnection = usePreparedConnection(environmentId);
  const result = useAtomValue(
    !canReadResource || environmentId === null || resource === null
      ? EMPTY_ASSET_URL_ATOM
      : assetEnvironment.createUrl({
          environmentId,
          input: assetUrlInput(resource, variant),
        }),
  );
  const refresh = useAtomQueryRunner(assetEnvironment.createUrl, REFRESH_QUERY);
  const requestKey =
    !canReadResource || environmentId === null || resource === null
      ? null
      : JSON.stringify([environmentId, resource, variant ?? null]);
  const hasSettledFailure = requestKey !== null && result._tag === "Failure" && !result.waiting;
  const checkedKeyRef = useRef<string | null>(null);
  // The cache keeps a failure long after the machine recovers, so a view that opens on one asks
  // again. Only the first result per request counts: a failure that arrives later is fresh.
  useEffect(() => {
    if (requestKey === null || checkedKeyRef.current === requestKey) return;
    checkedKeyRef.current = requestKey;
    if (!hasSettledFailure || environmentId === null || resource === null) return;
    void refresh({ environmentId, input: assetUrlInput(resource, variant) });
  }, [environmentId, hasSettledFailure, refresh, requestKey, resource, variant]);
  if (!canReadResource) return { _tag: fileAccess.isPending ? "Loading" : "Failure" };
  const state = assetUrlStateFromResult(
    result,
    preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null,
  );
  // An old failure is not a verdict on the file while it is being asked for again.
  return state._tag === "Failure" && result.waiting ? { _tag: "Loading" } : state;
}

export function useAssetUrlRefresh(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  /** The variant the view shows, so the refresh reaches the URL it is reading. */
  variant?: AssetVariant,
): () => Promise<string | null> {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const refresh = useAtomQueryRunner(assetEnvironment.createUrl, REFRESH_QUERY);
  return useCallback(async () => {
    if (environmentId === null || resource === null || httpBaseUrl === null) return null;
    const result = await refresh({ environmentId, input: assetUrlInput(resource, variant) });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
  }, [environmentId, resource, variant, refresh, httpBaseUrl]);
}

export function useAssetUrls(
  environmentId: EnvironmentId,
  resources: ReadonlyArray<AssetResource>,
): ReadonlyArray<string | null> {
  const preparedConnection = usePreparedConnection(environmentId);
  const { canReadFiles } = useFilesystemReadAccess(environmentId);
  const allowedResources = useMemo(
    () =>
      canReadFiles
        ? resources
        : resources.filter((resource) => !assetResourceReadsHostFiles(resource)),
    [canReadFiles, resources],
  );
  const results = useAtomValue(
    assetEnvironment.createUrls({
      environmentId,
      resources: allowedResources,
    }),
  );
  return useMemo(() => {
    if (preparedConnection._tag === "None") return resources.map(() => null);
    let resultIndex = 0;
    return resources.map((resource) => {
      if (!canReadFiles && assetResourceReadsHostFiles(resource)) return null;
      const result = results[resultIndex++];
      return result && AsyncResult.isSuccess(result)
        ? resolveAssetUrl(preparedConnection.value.httpBaseUrl, result.value.relativeUrl)
        : null;
    });
  }, [canReadFiles, preparedConnection, resources, results]);
}
