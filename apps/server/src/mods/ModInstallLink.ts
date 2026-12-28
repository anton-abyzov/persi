/**
 * Installing a catalog mod from a link:
 * `studio://install-mod?slug=<slug>&sha256=<hash>` (1627).
 *
 * Anyone can write such a link, so the link and the catalog's answer are both
 * read as hostile. The link gives a name and a hash and nothing else. The mod
 * is downloaded from one fixed address on verified-skill.com, never from an
 * address the link or the answer names, and no redirect is followed. Its files
 * are saved only when they hash to exactly what the link names and are a
 * loadable mod of that name. Saving goes through `StudioMods.propose`, so the
 * files land in this machine's mods folder and nowhere else.
 *
 * A link approves nothing. The mod stays pending until a person approves its
 * hash on the card (`mods.approve`, `ModApprovalGate`).
 *
 * @module ModInstallLink
 */
import {
  type CardAnswerProvenance,
  MOD_NAME_PATTERN,
  ModManifest,
  type ModInstallLinkInput,
  type ModInstallLinkResult,
  ModsError,
  WS_METHODS,
  WsModInstallLinkRpcGroup,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { requirePerson } from "../auth/requirePerson.ts";
import * as ServerConfig from "../config.ts";
import { sha256 as hashSha256 } from "../nodeCrypto.ts";
import { RpcInstrumentation } from "../observability/RpcInstrumentation.ts";
import starterFiles from "./starters.json" with { type: "json" };
import * as StudioMods from "./StudioMods.ts";

/** The one place a link's mod is downloaded from. */
export const MOD_CATALOG_ORIGIN = "https://verified-skill.com";
const MOD_CATALOG_HOST = "verified-skill.com";
const DOWNLOAD_TIMEOUT_MS = 15_000;
/**
 * The most that is read of the catalog's answer. JSON may write one byte of a
 * file as six (`\u0000`), so two files at their limits fit; anything longer is
 * dropped while it is read, never held whole first.
 */
export const MAX_DOWNLOAD_BYTES = 6 * (StudioMods.MAX_MANIFEST_BYTES + StudioMods.MAX_MODULE_BYTES);

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

const SAVED_NOTHING = "Nothing was saved.";

export const MOD_LINK_MESSAGES = {
  form: "This mod link is not complete, so nothing was downloaded. Open the mod's page on verified-skill.com and use its install button again.",
  host: "Persi downloads mods only from https://verified-skill.com. Nothing was downloaded.",
  unreachable: `Persi could not reach verified-skill.com. ${SAVED_NOTHING} Check the connection and use the link again.`,
  redirect: `verified-skill.com sent Persi to another address, and Persi follows none. ${SAVED_NOTHING}`,
  tooLarge: `The download is larger than a mod may be (16 KB for mod.json, 256 KB for its module). ${SAVED_NOTHING}`,
  malformed: `verified-skill.com did not answer with a mod Persi can read. ${SAVED_NOTHING}`,
  person: "Only a person using Persi on this machine can install a mod from a link.",
} as const;

const unknownMod = (slug: string) =>
  `verified-skill.com lists no mod named "${slug}". ${SAVED_NOTHING}`;
const failedStatus = (status: number) =>
  `verified-skill.com answered with an error (${status}). ${SAVED_NOTHING} Use the link again later.`;
const otherMod = (slug: string) =>
  `The link names "${slug}", but verified-skill.com answered with another mod. ${SAVED_NOTHING}`;
const otherContents = (slug: string) =>
  `The files verified-skill.com holds for "${slug}" are not the ones this link names. ${SAVED_NOTHING} The mod may have been updated: open its page on verified-skill.com and use its install button again.`;

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

/** The fields of the catalog's answer that are used; every other key is ignored. */
const CatalogMod = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  manifest: Schema.String,
  source: Schema.String,
  sha256: Schema.String,
});
const decodeCatalogMod = Schema.decodeUnknownExit(Schema.fromJsonString(CatalogMod));

type CatalogDownload =
  | {
      readonly ok: true;
      readonly manifest: string;
      readonly source: string;
      /** Of the two files as downloaded, computed here. */
      readonly sha256: string;
    }
  | { readonly ok: false; readonly message: string };

const failed = (message: string): CatalogDownload => ({ ok: false, message });

/**
 * The catalog address of a mod, or null when it would not be exactly
 * `https://verified-skill.com/api/v1/mods/<slug>`: another host, plain http, a
 * port, a login, a query or a path the name did not spell.
 */
export function catalogModUrl(slug: unknown, origin: string = MOD_CATALOG_ORIGIN): string | null {
  if (typeof slug !== "string" || !MOD_NAME_PATTERN.test(slug)) return null;
  let url: URL;
  try {
    url = new URL(`${origin}/api/v1/mods/${slug}`);
  } catch {
    return null;
  }
  const expected = `${MOD_CATALOG_ORIGIN}/api/v1/mods/${slug}`;
  return url.protocol === "https:" &&
    url.hostname === MOD_CATALOG_HOST &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.href === expected
    ? expected
    : null;
}

type CappedRead =
  | { readonly kind: "text"; readonly text: string }
  /** Past `maxBytes`: dropped while it was read. */
  | { readonly kind: "too-large" }
  /** The request was given up, or the body broke off. */
  | { readonly kind: "cut" }
  | { readonly kind: "not-text" };

/** Reads the body as UTF-8 text, counting while it reads: it is never held whole first. */
async function readCapped(
  body: Response["body"],
  maxBytes: number,
  signal: AbortSignal,
): Promise<CappedRead> {
  if (body === null) return { kind: "text", text: "" };
  const reader = body.getReader();
  const giveUp = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", giveUp, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      if (signal.aborted) return { kind: "cut" };
      const { done, value } = await reader.read();
      if (signal.aborted) return { kind: "cut" };
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        giveUp();
        return { kind: "too-large" };
      }
      chunks.push(value);
    }
  } catch {
    return { kind: "cut" };
  } finally {
    signal.removeEventListener("abort", giveUp);
  }
  try {
    return {
      kind: "text",
      text: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    };
  } catch {
    return { kind: "not-text" };
  }
}

/**
 * Downloads one catalog mod and checks everything that can be checked without
 * the link's hash. Never throws, and never asks any address but the catalog's.
 */
export async function downloadCatalogMod(
  slug: string,
  fetcher: typeof globalThis.fetch,
  options: { readonly origin?: string; readonly timeoutMs?: number } = {},
): Promise<CatalogDownload> {
  const url = catalogModUrl(slug, options.origin);
  if (url === null) return failed(MOD_LINK_MESSAGES.host);
  const signal = AbortSignal.timeout(options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "GET",
      headers: { accept: "application/json" },
      // Never followed: the catalog has one address, and a hijacked answer
      // must not send this machine's request anywhere else.
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
      signal,
    });
  } catch {
    return failed(MOD_LINK_MESSAGES.unreachable);
  }
  const drop = async (message: string) => {
    await response.body?.cancel().catch(() => undefined);
    return failed(message);
  };
  if (
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400) ||
    // An answer that says it came from anywhere else was not the catalog's.
    (response.url !== "" && response.url !== url)
  ) {
    return drop(MOD_LINK_MESSAGES.redirect);
  }
  if (response.status === 404) return drop(unknownMod(slug));
  if (response.status !== 200) return drop(failedStatus(response.status));
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
    return drop(MOD_LINK_MESSAGES.tooLarge);
  }
  const read = await readCapped(response.body, MAX_DOWNLOAD_BYTES, signal);
  if (read.kind === "too-large") return failed(MOD_LINK_MESSAGES.tooLarge);
  if (read.kind === "cut") return failed(MOD_LINK_MESSAGES.unreachable);
  if (read.kind === "not-text") return failed(MOD_LINK_MESSAGES.malformed);
  const decoded = decodeCatalogMod(read.text);
  if (Exit.isFailure(decoded)) return failed(MOD_LINK_MESSAGES.malformed);
  const mod = decoded.value;
  if (mod.slug !== slug || mod.name !== slug) return failed(otherMod(slug));
  if (
    byteLength(mod.manifest) > StudioMods.MAX_MANIFEST_BYTES ||
    byteLength(mod.source) > StudioMods.MAX_MODULE_BYTES
  ) {
    return failed(MOD_LINK_MESSAGES.tooLarge);
  }
  const sha256 = hashSha256([mod.manifest, "\0", mod.source], "hex");
  // The catalog's own hash of its own files: an answer that disagrees with itself is not read.
  if (mod.sha256 !== sha256) return failed(MOD_LINK_MESSAGES.malformed);
  return { ok: true, manifest: mod.manifest, source: mod.source, sha256 };
}

/**
 * The hash each starter built into the app has as plain files: the one its
 * catalog page shows. (As a starter it is listed under another, prefixed
 * hash, so a folder of the same files never inherits its approval.)
 */
const decodeStarterManifest = Schema.decodeUnknownSync(Schema.fromJsonString(ModManifest));
const starterCatalogHashes: ReadonlyMap<string, string> = new Map(
  starterFiles.map(({ manifest, source }) => [
    decodeStarterManifest(manifest).name,
    hashSha256([manifest, "\0", source], "hex"),
  ]),
);

const refused = (message: string): ModInstallLinkResult => ({ status: "refused", message });

type Mods = Pick<StudioMods.StudioMods["Service"], "list" | "read" | "propose">;

/** This machine's own mod of a name: a folder in its mods folder, never a starter or a project's. */
const isMachineMod = (mod: { readonly starter?: boolean; readonly project?: unknown }) =>
  mod.starter !== true && mod.project === undefined;

/**
 * Acts on a link's name and hash. Everything that ends in `refused`,
 * `starter` or `replace` has written nothing.
 */
const installModFromLink = Effect.fn("ModInstallLink.install")(function* (
  input: ModInstallLinkInput,
  deps: ModInstallLinkDeps,
) {
  const { mods, fs, path } = deps;
  const { slug, sha256 } = input;
  // Checked before any address is built from the name or any path is joined to it.
  if (!MOD_NAME_PATTERN.test(slug) || !SHA256_PATTERN.test(sha256)) {
    return refused(MOD_LINK_MESSAGES.form);
  }

  const builtIn = starterCatalogHashes.get(slug);
  if (builtIn !== undefined) {
    if (builtIn !== sha256) {
      return refused(
        `"${slug}" is built into Persi, and this link names other contents than this version of Persi holds. Nothing was downloaded. Update Persi, then turn the mod on in Settings > Mods.`,
      );
    }
    // Approved there, as the starter it is: nothing is downloaded or written.
    const listed = (yield* mods.list).mods;
    return {
      status: "starter",
      name: slug,
      hidden: listed.some((mod) => mod.name === slug && isMachineMod(mod)),
    } satisfies ModInstallLinkResult;
  }

  const download = yield* Effect.promise(() =>
    downloadCatalogMod(
      slug,
      deps.fetcher,
      deps.origin === undefined ? {} : { origin: deps.origin },
    ),
  );
  if (!download.ok) return refused(download.message);
  if (download.sha256 !== sha256) return refused(otherContents(slug));
  // The rules every mod folder meets, with the name the link gave as the folder's.
  const checked = StudioMods.inspectModContents(slug, download.manifest, () => download.source);
  if (checked.problems.length > 0 || checked.manifest === null || checked.sha256 !== sha256) {
    return refused(
      `The copy of "${slug}" on verified-skill.com is not a mod Persi can load. ${SAVED_NOTHING} ${checked.problems.join("; ")}`.trim(),
    );
  }

  const listed = (yield* mods.list).mods;
  const own = listed.find((mod) => mod.name === slug && isMachineMod(mod));
  const holder = listed.find((mod) => mod.name === slug);
  if (own === undefined && holder?.project !== undefined) {
    return refused(
      `The project "${holder.project.title}" already shares a mod named "${slug}", and a name is one mod on this machine. ${SAVED_NOTHING}`,
    );
  }

  // What the mods folder holds under this name now, listed or not.
  const target = path.join(deps.modsDir, slug);
  const present =
    Option.isSome(yield* fs.readLink(target).pipe(Effect.option)) ||
    (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false)));
  if (present) {
    const current = yield* mods.read({ name: slug });
    if (current.sha256 === sha256 && current.problems.length === 0) {
      // Exactly these files are there already: nothing is written.
      if (own === undefined) {
        return refused(
          `This machine's mods folder holds more than ${StudioMods.MAX_MODS} mods, the most Persi loads, and "${slug}" is one of those left out. Remove a mod folder you do not use, then use the link again.`,
        );
      }
      return {
        status: own.status === "approved" ? "approved" : "review",
        name: slug,
        sha256,
      } satisfies ModInstallLinkResult;
    }
    // Other contents under this name are the person's: replaced only once
    // they agreed, having seen both hashes, and only if it is still that folder.
    const existingSha256 = current.sha256 ?? "";
    if (input.replace === undefined || input.replace !== existingSha256) {
      return {
        status: "replace",
        name: slug,
        sha256,
        existingSha256,
      } satisfies ModInstallLinkResult;
    }
  }

  const proposal = yield* mods.propose({
    name: slug,
    manifestText: download.manifest,
    source: download.source,
    // Files a link brought wait for the card, whatever was approved under this name before.
    forgetApproval: true,
  });
  if (!proposal.written) {
    return refused(`${SAVED_NOTHING} ${proposal.problems.join(" ")}`.trim());
  }
  if (proposal.mod.sha256 !== sha256) {
    // Cannot happen for files that hashed to the link's hash a moment ago;
    // a card is never shown for a hash the link did not name.
    return refused(otherContents(slug));
  }
  yield* Effect.logInfo("mods.installLink.saved", { name: slug, sha256 });
  if (proposal.mod.status === "approved") {
    // Cannot happen once the earlier record is dropped; never report files a
    // link just wrote as approved.
    return refused(
      `The files of "${slug}" were saved, but Persi could not leave the mod waiting for your approval. Turn it off in Settings > Mods if you did not expect it.`,
    );
  }
  return { status: "review", name: slug, sha256 } satisfies ModInstallLinkResult;
});

export interface ModInstallLinkDeps {
  readonly mods: Mods;
  readonly modsDir: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly fetcher: typeof globalThis.fetch;
  /** Tests only: the catalog has one address. */
  readonly origin?: string;
}

/**
 * `installModFromLink` for one connection. `session` is who the connection
 * is, classified per call: a link is acted on only for a person, and for
 * anyone else nothing is downloaded.
 */
export const installModFromLinkAs =
  (session: Effect.Effect<CardAnswerProvenance | undefined>, deps: ModInstallLinkDeps) =>
  (input: ModInstallLinkInput) =>
    installModFromLink(input, deps).pipe(
      requirePerson(session, {
        method: WS_METHODS.modsInstallFromLink,
        log: "mods.installLink.refused",
        refusal: () => new ModsError({ detail: MOD_LINK_MESSAGES.person }),
      }),
    );

/** The `mods.installFromLink` handler. */
export const layerRpcHandlers = (
  session: Effect.Effect<CardAnswerProvenance | undefined>,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
) =>
  WsModInstallLinkRpcGroup.middleware(RpcInstrumentation).toLayer(
    Effect.gen(function* () {
      const mods = yield* StudioMods.StudioMods;
      const { modsDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return {
        [WS_METHODS.modsInstallFromLink]: installModFromLinkAs(session, {
          mods,
          modsDir,
          fs,
          path,
          fetcher,
        }),
      };
    }),
  );
