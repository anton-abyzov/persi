/**
 * The names the Persi CLI answers to (docs/studio/naming.md). No install has all of them:
 * the npm package `persi` adds only `persi`, `specwithcode` adds the two older names, the
 * desktop app adds `persi` and `specwithcode`, and install.ps1 adds `persi` and
 * `specweave-studio`. So text never hard-codes one; it asks `cliNameForText`.
 */
export const STUDIO_CLI_NAMES = ["specweave-studio", "specwithcode", "persi"] as const;
export type StudioCliName = (typeof STUDIO_CLI_NAMES)[number];

/** The name for text when nothing says what is installed: every current installer adds it. */
export const DEFAULT_CLI_NAME = "persi" satisfies StudioCliName;

export const isStudioCliName = (value: string | undefined): value is StudioCliName =>
  value !== undefined && (STUDIO_CLI_NAMES as ReadonlyArray<string>).includes(value);

/**
 * The command name to print from code that both a server and a browser load. A CLI process and
 * a server each put their name in STUDIO_CLI_NAME as they start (apps/server/src/cli/cliName.ts);
 * a browser has no environment and gets the default.
 */
export const cliNameForText = (): StudioCliName => {
  const name =
    typeof process === "undefined" ? undefined : (process.env?.["STUDIO_CLI_NAME"] ?? undefined);
  return isStudioCliName(name) ? name : DEFAULT_CLI_NAME;
};
