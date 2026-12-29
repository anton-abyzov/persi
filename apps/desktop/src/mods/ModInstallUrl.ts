/**
 * The link a catalog page uses to offer a mod to this app:
 * `studio://install-mod?slug=<slug>&sha256=<hash>`.
 *
 * Anyone can put such a link on any page, so it is read as hostile text. It
 * names a mod and the hash of the files the person saw on the catalog page,
 * and nothing else: every other parameter is ignored, and no host, path or
 * address in the link is ever used. The server decides where the mod is
 * downloaded from. A link only ever leads to an approval card; it approves
 * nothing.
 *
 * No imports, so the module loads anywhere in the desktop process.
 */

/** The link's host. `studio://app/...` stays the app's own pages. */
const MOD_INSTALL_HOST = "install-mod";

/** The mod name rule of `packages/contracts/src/mods.ts` (`MOD_NAME_PATTERN`). */
const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/u;
/** A real link is under 150 characters; a longer one is never parsed. */
const MAX_LINK_LENGTH = 512;

type ModInstallUrl =
  | { readonly kind: "install"; readonly slug: string; readonly sha256: string }
  /** Addressed to the installer, but not a link this app can act on. */
  | { readonly kind: "invalid" };

/**
 * What the main window is handed for an install link (`DesktopOpenRequest`).
 * Both values are empty for a link that could not be read: the machine then
 * answers with why, in the same words as for any other refusal.
 */
export interface ModInstallOpenRequest {
  readonly kind: "install-mod";
  readonly slug: string;
  readonly sha256: string;
}

const prefixOf = (scheme: string) => `${scheme}://${MOD_INSTALL_HOST}`;

/** The part after the host when `value` is addressed to the install host of `scheme`, else null. */
function installLinkRest(value: unknown, scheme: string): string | null {
  if (typeof value !== "string" || typeof scheme !== "string") return null;
  if (!SCHEME_PATTERN.test(scheme)) return null;
  const prefix = prefixOf(scheme);
  if (!value.startsWith(prefix)) return null;
  const rest = value.slice(prefix.length);
  // `studio://install-mod-x` or `studio://install-mod.example` is another host.
  return rest === "" || rest.startsWith("?") || rest.startsWith("/") || rest.startsWith("#")
    ? rest
    : null;
}

const invalid: ModInstallUrl = { kind: "invalid" };

/**
 * Reads an install link. `null` means the value is not an install link at
 * all, so another handler may take it. The scheme, host and separators are
 * compared character for character; `new URL` would accept an uppercase
 * scheme, credentials, a port or embedded whitespace.
 */
export function parseModInstallUrl(value: unknown, scheme: string): ModInstallUrl | null {
  const rest = installLinkRest(value, scheme);
  if (rest === null) return null;
  if ((value as string).length > MAX_LINK_LENGTH) return invalid;
  // A browser may add one slash after the host.
  const query = rest.startsWith("/?") ? rest.slice(2) : rest.startsWith("?") ? rest.slice(1) : null;
  if (query === null || query.includes("#")) return invalid;
  let slug: string | undefined;
  let sha256: string | undefined;
  for (const part of query.split("&")) {
    const equals = part.indexOf("=");
    const key = equals === -1 ? part : part.slice(0, equals);
    // Every other parameter is ignored, whatever it holds.
    if (key !== "slug" && key !== "sha256") continue;
    let text: string;
    try {
      text = decodeURIComponent(equals === -1 ? "" : part.slice(equals + 1));
    } catch {
      return invalid;
    }
    // A link that names two mods or two hashes names none.
    if (key === "slug") {
      if (slug !== undefined) return invalid;
      slug = text;
    } else {
      if (sha256 !== undefined) return invalid;
      sha256 = text;
    }
  }
  if (slug === undefined || sha256 === undefined) return invalid;
  if (!SLUG_PATTERN.test(slug) || !SHA256_PATTERN.test(sha256)) return invalid;
  return { kind: "install", slug, sha256 };
}

/** The open request for an install link, or null for anything that is not one. */
export function modInstallOpenRequest(
  value: unknown,
  scheme: string,
): ModInstallOpenRequest | null {
  const link = parseModInstallUrl(value, scheme);
  if (link === null) return null;
  return link.kind === "install"
    ? { kind: "install-mod", slug: link.slug, sha256: link.sha256 }
    : { kind: "install-mod", slug: "", sha256: "" };
}
