import { Rpc } from "effect/rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { ModsError } from "./mods.ts";

/**
 * Installing a catalog mod from a link (1627):
 * `studio://install-mod?slug=<slug>&sha256=<hash>`.
 *
 * The link names a mod and the hash of the files its catalog page showed. The
 * machine downloads that mod from the catalog, never from an address in the
 * link, and saves it as pending only when its files have exactly that hash.
 * A link approves nothing: approval stays `mods.approve`, a person's own.
 */

/** Both values arrive from a link anyone could write; the machine checks their form itself. */
const LinkText = Schema.String.check(Schema.isMaxLength(128));

export const ModInstallLinkInput = Schema.Struct({
  slug: LinkText,
  sha256: LinkText,
  /**
   * The person agreed to replace the mod of this name that the mods folder
   * holds now: the hash of that folder as they saw it, or an empty text for a
   * folder that could not be read as a mod. Nothing is replaced when the
   * folder holds anything else by then.
   */
  replace: Schema.optionalKey(LinkText),
  /**
   * The notice of this link was closed or declined without approval: the
   * folder goes again when this link wrote it where there was none, it is
   * still exactly those files and nobody approved them. Nothing is downloaded.
   */
  discard: Schema.optionalKey(Schema.Boolean),
});
export type ModInstallLinkInput = typeof ModInstallLinkInput.Type;

/**
 * What the link came to.
 *
 * - `review`: the mod is in the mods folder at exactly the link's hash and
 *   waits for approval; show its approval card.
 * - `approved`: a person already approved exactly these contents; nothing changed.
 * - `starter`: the mod is built into the app at these contents; nothing was
 *   written. `hidden` says a folder of the same name hides the built-in one.
 * - `replace`: the mods folder holds another mod of this name; nothing was
 *   written. Asking again with `replace` set to `existingSha256` replaces it.
 * - `discarded`: the answer to `discard`; `removed` says whether the folder went.
 * - `refused`: nothing was written; `message` says why in plain words.
 *
 * `saved` says this call wrote the files; without it they were there already.
 * `created` says it wrote them where no folder was: only then does a notice
 * that ends without approval ask for the folder to go (`discard`).
 */
export const ModInstallLinkResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literals(["review", "approved"]),
    name: Schema.String,
    sha256: Schema.String,
    saved: Schema.optionalKey(Schema.Boolean),
    created: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    status: Schema.Literal("discarded"),
    name: Schema.String,
    /** The folder went. Without it the mod is as it was: pending, or a person's own. */
    removed: Schema.Boolean,
  }),
  Schema.Struct({
    status: Schema.Literal("starter"),
    name: Schema.String,
    hidden: Schema.Boolean,
  }),
  Schema.Struct({
    status: Schema.Literal("replace"),
    name: Schema.String,
    sha256: Schema.String,
    /** Empty when the folder there now cannot be read as a mod. */
    existingSha256: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("refused"),
    message: Schema.String,
  }),
]);
export type ModInstallLinkResult = typeof ModInstallLinkResult.Type;

export const MOD_INSTALL_LINK_RPC_METHODS = {
  modsInstallFromLink: "mods.installFromLink",
} as const;

export const modInstallLinkRpcs = [
  Rpc.make(MOD_INSTALL_LINK_RPC_METHODS.modsInstallFromLink, {
    payload: ModInstallLinkInput,
    success: ModInstallLinkResult,
    error: Schema.Union([ModsError, EnvironmentAuthorizationError]),
  }),
] as const;
