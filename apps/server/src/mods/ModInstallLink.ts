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
 * hash on the card (`mods.approve`, `ModApprovalGate`). The card reads the
 * files it shows from the mods folder, so they are saved before it appears;
 * a notice closed or declined without approval takes the folder it wrote
 * away again (`discard`).
 *
 * One link is acted on at a time, and only a few a minute: a page can fire
 * links faster than a person can read a card.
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
import * as Clock from "effect/Clock";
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

/** Downloads a machine starts for links within `LINK_WINDOW_MS`, at most. */
export const MAX_LINKS_PER_WINDOW = 6;
const LINK_WINDOW_MS = 60_000;
/** Folders written and not yet decided about that are remembered for `discard`. */
const MAX_REMEMBERED_WRITES = 64;

/**
 * What a machine remembers about install links between calls, across all of
 * its connections: whether one is being acted on, when the last few began,
 * and which folders a link wrote where nothing was before.
 */
export interface ModInstallLinkState {
  /** Takes the one place for a download, or says no: one is running, or too many began lately. */
  readonly enter: (nowMs: number) => boolean;
  readonly leave: () => void;
  /** A link wrote this folder where there was none. */
  readonly noteWritten: (slug: string, sha256: string) => void;
  /** Whether a link wrote it; forgotten once asked. */
  readonly takeWritten: (slug: string, sha256: string) => boolean;
  /** The folder of this name is a person's now: replaced with their word, or approved. */
  readonly forgetWritten: (slug: string) => void;
}

export const makeModInstallLinkState = (): ModInstallLinkState => {
  let busy = false;
  let began: ReadonlyArray<number> = [];
  /** By name: one folder of a name, so one memory of it. */
  const written = new Map<string, string>();
  return {
    enter: (nowMs) => {
      // A start that lies ahead of now is from before the clock was set back: it holds no place.
      began = began.filter((at) => at <= nowMs && nowMs - at < LINK_WINDOW_MS);
      if (busy || began.length >= MAX_LINKS_PER_WINDOW) return false;
      busy = true;
      began = [...began, nowMs];
      return true;
    },
    leave: () => {
      busy = false;
    },
    noteWritten: (slug, sha256) => {
      written.delete(slug);
      written.set(slug, sha256);
      for (const oldest of written.keys()) {
        if (written.size <= MAX_REMEMBERED_WRITES) break;
        written.delete(oldest);
      }
    },
    takeWritten: (slug, sha256) => {
      const noted = written.get(slug) === sha256;
      written.delete(slug);
      return noted;
    },
    forgetWritten: (slug) => void written.delete(slug),
  };
};

/** This machine's, for every connection of the running server. */
const machineLinkState = makeModInstallLinkState();

const SAVED_NOTHING = "Nothing was saved.";

export const MOD_LINK_MESSAGES = {
  form: "This mod link is not complete, so nothing was downloaded. Open the mod's page on verified-skill.com and use its install button again.",
  host: "Persi downloads mods only from https://verified-skill.com. Nothing was downloaded.",
  unreachable: `Persi could not reach verified-skill.com. ${SAVED_NOTHING} Check the connection and use the link again.`,
  redirect: `verified-skill.com sent Persi to another address, and Persi follows none. ${SAVED_NOTHING}`,
  tooLarge: `The download is larger than a mod may be (16 KB for mod.json, 256 KB for its module). ${SAVED_NOTHING}`,
  malformed: `verified-skill.com did not answer with a mod Persi can read. ${SAVED_NOTHING}`,
  person: "Only a person using Persi on this machine can install a mod from a link.",
  tooMany: "Too many install links at once. Nothing was downloaded. Try again in a minute.",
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
  // Every way out but a body read to its end lets go of it: an abort that
  // came before the listener was added never calls the listener.
  const cut = (): CappedRead => {
    giveUp();
    return { kind: "cut" };
  };
  signal.addEventListener("abort", giveUp, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      if (signal.aborted) return cut();
      const { done, value } = await reader.read();
      if (signal.aborted) return cut();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        giveUp();
        return { kind: "too-large" };
      }
      chunks.push(value);
    }
  } catch {
    return cut();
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
  options: { readonly timeoutMs?: number } = {},
): Promise<CatalogDownload> {
  const url = catalogModUrl(slug);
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
  // Only JSON is read at all: a sign-in page or an error page is not held in memory first.
  const mediaType = (response.headers.get("content-type") ?? "").split(";")[0] ?? "";
  if (mediaType.trim().toLowerCase() !== "application/json") {
    return drop(MOD_LINK_MESSAGES.malformed);
  }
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

type Mods = Pick<StudioMods.StudioMods["Service"], "list" | "read" | "propose" | "discardPending">;

/** This machine's own mod of a name: a folder in its mods folder, never a starter or a project's. */
const isMachineMod = (mod: { readonly starter?: boolean; readonly project?: unknown }) =>
  mod.starter !== true && mod.project === undefined;

/**
 * Nothing is ever saved over a link or a file of this name, so nothing is
 * downloaded for one and no replacement is offered.
 */
const refusalForNoFolder = Effect.fn(function* (
  slug: string,
  target: string,
  fs: FileSystem.FileSystem,
) {
  const inTheWay = Option.isSome(yield* fs.readLink(target).pipe(Effect.option))
    ? "a link"
    : Option.match(yield* fs.stat(target).pipe(Effect.option), {
        onNone: () => null,
        onSome: (info) => (info.type === "Directory" ? null : "not a folder"),
      });
  return inTheWay === null
    ? null
    : refused(
        `"${slug}" in this machine's mods folder is ${inTheWay}, so a mod cannot be saved there. ${SAVED_NOTHING} Move or remove it, then use the link again.`,
      );
});

/**
 * Saves a checked download as pending, or says what stands in the way. The
 * folder of this name is looked at here and again inside `propose`, under
 * the lock all mod writes take: one that changed in between is not replaced.
 */
const saveDownload = (
  input: ModInstallLinkInput,
  files: { readonly manifest: string; readonly source: string },
  deps: ModInstallLinkDeps,
  /** A folder that changed under the write is looked at once more, as if never agreed to. */
  again: boolean,
): Effect.Effect<ModInstallLinkResult, ModsError> =>
  Effect.gen(function* () {
    const { mods, fs, path } = deps;
    const { slug, sha256 } = input;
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
    // One that appeared while the mod was downloaded is refused like one found before.
    const blocked = yield* refusalForNoFolder(slug, target, fs);
    if (blocked !== null) return blocked;
    const present =
      Option.isSome(yield* fs.readLink(target).pipe(Effect.option)) ||
      (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false)));
    let expectedExisting: string | null = null;
    if (present) {
      const current = yield* mods.read({ name: slug });
      if (current.sha256 === sha256 && current.problems.length === 0) {
        // Exactly these files are there already: nothing is written.
        if (own === undefined) {
          return refused(
            `This machine's mods folder holds more than ${StudioMods.MAX_MODS} mods, the most Persi loads, and "${slug}" is one of those left out. Remove a mod folder you do not use, then use the link again.`,
          );
        }
        // Approved: a person decided about this folder, so no link takes it away.
        if (own.status === "approved") deps.state.forgetWritten(slug);
        return {
          status: own.status === "approved" ? "approved" : "review",
          name: slug,
          sha256,
          saved: false,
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
      expectedExisting = existingSha256;
      // Replaced with the person's word: whatever a link made under this name
      // earlier, the folder is theirs from here on and is never taken away.
      deps.state.forgetWritten(slug);
    }

    const proposal = yield* mods.propose({
      name: slug,
      manifestText: files.manifest,
      source: files.source,
      // Files a link brought wait for the card, whatever was approved under this name before.
      forgetApproval: true,
      expectedExisting,
    });
    if (!proposal.written) {
      if (proposal.existingChanged === true && again) {
        const { replace: _agreed, ...asNew } = input;
        return yield* saveDownload(asNew, files, deps, false);
      }
      return refused(`${SAVED_NOTHING} ${proposal.problems.join(" ")}`.trim());
    }
    if (proposal.mod.sha256 !== sha256) {
      // Cannot happen for files that hashed to the link's hash a moment ago;
      // a card is never shown for a hash the link did not name.
      return refused(otherContents(slug));
    }
    // Only a folder made where there was none is taken away again unapproved;
    // one the person agreed to replace stays as they left it.
    if (expectedExisting === null) deps.state.noteWritten(slug, sha256);
    yield* Effect.logInfo("mods.installLink.saved", { name: slug, sha256 });
    if (proposal.mod.status === "approved") {
      // Cannot happen once the earlier record is dropped; never report files a
      // link just wrote as approved.
      return refused(
        `The files of "${slug}" were saved, but Persi could not leave the mod waiting for your approval. Turn it off in Settings > Mods if you did not expect it.`,
      );
    }
    return {
      status: "review",
      name: slug,
      sha256,
      saved: true,
      ...(expectedExisting === null ? { created: true } : {}),
    } satisfies ModInstallLinkResult;
  });

/**
 * Acts on a link's name and hash. Everything that ends in `refused`,
 * `starter` or `replace` has written nothing.
 */
const installModFromLink = Effect.fn("ModInstallLink.install")(function* (
  input: ModInstallLinkInput,
  deps: ModInstallLinkDeps,
) {
  const { mods, fs, path, state } = deps;
  const { slug, sha256 } = input;
  // Checked before any address is built from the name or any path is joined to it.
  if (!MOD_NAME_PATTERN.test(slug) || !SHA256_PATTERN.test(sha256)) {
    return refused(MOD_LINK_MESSAGES.form);
  }

  if (input.discard === true) {
    // The notice was closed or declined: the folder goes only when a link
    // wrote it, it is still exactly those two files, and nobody approved it.
    const removed = state.takeWritten(slug, sha256)
      ? yield* mods.discardPending({ name: slug, sha256 })
      : false;
    if (removed) yield* Effect.logInfo("mods.installLink.discarded", { name: slug, sha256 });
    return { status: "discarded", name: slug } satisfies ModInstallLinkResult;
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

  const blocked = yield* refusalForNoFolder(slug, path.join(deps.modsDir, slug), fs);
  if (blocked !== null) return blocked;

  const download = Effect.gen(function* () {
    const download = yield* Effect.promise(() => downloadCatalogMod(slug, deps.fetcher));
    if (!download.ok) return refused(download.message);
    if (download.sha256 !== sha256) return refused(otherContents(slug));
    // The rules every mod folder meets, with the name the link gave as the folder's.
    const checked = StudioMods.inspectModContents(slug, download.manifest, () => download.source);
    if (checked.problems.length > 0 || checked.manifest === null || checked.sha256 !== sha256) {
      return refused(
        `The copy of "${slug}" on verified-skill.com is not a mod Persi can load. ${SAVED_NOTHING} ${checked.problems.join("; ")}`.trim(),
      );
    }
    return yield* saveDownload(input, download, deps, true);
  });
  // The place is taken and given back as one step: an interrupt between the
  // two cannot leave it taken for good.
  return yield* Effect.acquireUseRelease(
    Clock.currentTimeMillis.pipe(Effect.map(state.enter)),
    (entered) => (entered ? download : Effect.succeed(refused(MOD_LINK_MESSAGES.tooMany))),
    (entered) => (entered ? Effect.sync(state.leave) : Effect.void),
  );
});

export interface ModInstallLinkDeps {
  readonly mods: Mods;
  readonly modsDir: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly fetcher: typeof globalThis.fetch;
  readonly state: ModInstallLinkState;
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
          state: machineLinkState,
        }),
      };
    }),
  );
