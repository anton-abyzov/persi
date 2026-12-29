import nativeWireParity from "./invariants/native-wire-parity.mjs";
import providerSpawnSitesListed from "./invariants/provider-spawn-sites-listed.mjs";

// The guardrails the required PR gate runs besides types and tests: each one exists because past
// bugs of its kind reached main. docs/internals/guardrails.md says how to add or drop one.
//
// LINT_RULES: `name` is the rule as configured, `reported` its code in oxlint's output when that
// differs, `plugin` the built-in plugins it needs, `files`/`exclude` the paths it covers. An
// `advisory` entry warns and never fails the gate.
const TESTS = ["**/*.{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}"];

const NOT_PRODUCT = [
  ...TESTS,
  "**/*.{testkit,fixture,testHarness,test-fixtures}.{ts,tsx}",
  "**/*TestKit.ts",
  "**/{test,tests,testkit}/**",
  "**/_generated/**",
];
const HOST = ["**/apps/server/src/**", "**/apps/desktop/src/**", "**/packages/*/src/**"];
const PRODUCT = [...HOST, "**/apps/web/src/**", "**/infra/*/src/**"];
const product = (name, files) => ({ name, files, exclude: NOT_PRODUCT });
// Warns only: false on more than 1% of the changes not used to write it, or as said below.
const advisory = (name, files) => ({ ...product(name, files), advisory: true });

export const LINT_RULES = [
  advisory("studio/no-posix-only-path-test", PRODUCT),
  product("studio/redact-url-login", PRODUCT),
  advisory("studio/open-untrusted-file-safely", HOST),
  product("studio/guard-refuses-unknown", PRODUCT),
  // One of its two past bugs was only half repaired by the fix that silences it.
  advisory("studio/require-settled-machine-lists", ["**/apps/web/src/**"]),
  product("studio/no-bare-windows-system-tool", HOST),
  advisory("studio/mask-account-in-ui", ["**/apps/web/src/**"]),
];

/** Cross-file checks: `{ name, source, reads: RegExp, run(tree) => { file, line, message }[] }`.
 * A finding is matched by its source line, or by its own `text` when it gives one. */
export const INVARIANTS = [nativeWireParity, providerSpawnSitesListed];
