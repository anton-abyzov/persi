// @effect-diagnostics nodeBuiltinImport:off -- short-lived, process-local HMACs.
import * as NodeCrypto from "node:crypto";
import type { ArtifactSnapshotId } from "@specweave-studio/contracts";
import { ConnectDeviceTrust, type DeviceBinding } from "../fleet/ConnectDeviceTrust.ts";
import { viewClaimSuffix, viewRefused } from "../fleet/deviceBoundTransfers.ts";
import * as Clock from "effect/Clock";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as ServerConfig from "../config.ts";
import { SnapshotStore } from "./SnapshotStore.ts";
import { appAncestors, pageHeaders, wrapperDocument, wrapperHeaders } from "./snapshotPolicy.ts";

const prefix = "/api/snapshots/view";
// A restart invalidates previews. No long-lived share key is used here.
const key = NodeCrypto.randomBytes(32);
const sign = (claim: string) => NodeCrypto.createHmac("sha256", key).update(claim).digest("hex");
const lifetime = 5 * 60 * 1000;

export const mintView = (
  id: ArtifactSnapshotId,
  scripts: boolean,
  now: number,
  binding?: DeviceBinding,
) => {
  const expiresAt = now + lifetime;
  const claim = [id, Number(scripts), expiresAt].join(".") + viewClaimSuffix(binding);
  return {
    relativeUrl: prefix + "/" + claim + "." + sign(claim) + "/snapshot.html",
    scripts,
    expiresAt,
  };
};

const parseView = (path: string, now: number) => {
  const match =
    /^\/api\/snapshots\/view\/(([a-f0-9]{32})\.([01])\.(\d{13})(?:\.([A-Za-z0-9_-]+))?)\.([a-f0-9]{64})\/(page\/)?snapshot\.html$/.exec(
      path,
    );
  if (!match) return null;
  const [, claim, id, flag, expiry, segment, mac, inner] = match;
  if (
    !claim ||
    !id ||
    !mac ||
    Number(expiry) <= now ||
    !NodeCrypto.timingSafeEqual(Buffer.from(mac), Buffer.from(sign(claim)))
  )
    return null;
  return { segment, id: id as ArtifactSnapshotId, scripts: flag === "1", inner: !!inner };
};

const refusal = (status: number) =>
  HttpServerResponse.text(status === 403 ? "Open the snapshot viewer." : "Snapshot unavailable.", {
    status,
    headers: {
      ...(status === 405 ? { allow: "GET" } : {}),
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
      vary: "Sec-Fetch-Dest",
      "referrer-policy": "no-referrer",
    },
  });

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const store = yield* SnapshotStore;
    const trust = yield* ConnectDeviceTrust;
    const config = yield* ServerConfig.ServerConfig;
    const ancestors = appAncestors(
      config.devUrl ? [config.devUrl.origin, ...config.devAllowedOrigins] : [],
    );
    return HttpRouter.add(
      "GET",
      `${prefix}/*`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.method !== "GET") return refusal(405);
        const parsed = HttpServerRequest.toURL(request);
        if (Option.isNone(parsed)) return refusal(400);
        const url = parsed.value;
        if (
          !/^https?:$/.test(url.protocol) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          !/^[a-z0-9.\-\[\]:]+$/i.test(url.host)
        )
          return refusal(400);
        const view = parseView(url.pathname, yield* Clock.currentTimeMillis);
        if (!view || (yield* viewRefused(trust, view.segment))) return refusal(404);
        const destination = request.headers["sec-fetch-dest"];
        if (view.inner && destination !== "iframe") {
          if (destination !== "document") return refusal(403);
          return HttpServerResponse.redirect(
            url.pathname.replace("/page/snapshot.html", "/snapshot.html"),
            {
              status: 302,
              headers: {
                "x-content-type-options": "nosniff",
                "cache-control": "private, no-store",
                vary: "Sec-Fetch-Dest",
                "referrer-policy": "no-referrer",
              },
            },
          );
        }

        const result = yield* store.read(view.id).pipe(Effect.option);
        if (Option.isNone(result)) return refusal(404);
        const { manifest, page } = result.value;
        const contentType = "text/html; charset=utf-8";
        if (view.inner)
          return HttpServerResponse.uint8Array(page, {
            contentType,
            headers: pageHeaders(view.scripts, ancestors),
          });
        const inner = new URL("page/snapshot.html", url);
        return HttpServerResponse.text(wrapperDocument(manifest.title, inner, view.scripts), {
          contentType,
          headers: wrapperHeaders(inner, ancestors),
        });
      }),
    );
  }),
);
