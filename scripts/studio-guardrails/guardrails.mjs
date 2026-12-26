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

export const LINT_RULES = [
  product("studio/no-posix-only-path-test", PRODUCT),
  product("studio/redact-url-login", PRODUCT),
  product("studio/open-untrusted-file-safely", HOST),
  product("studio/guard-refuses-unknown", PRODUCT),
  product("studio/require-settled-machine-lists", ["**/apps/web/src/**"]),
  // One past bug, below the two a gate needs.
  { ...product("studio/no-bare-windows-system-tool", HOST), advisory: true },
];

/** Cross-file checks: `{ name, source, reads: RegExp, run(tree) => { file, line, message }[] }`.
 * A finding is matched by its source line, or by its own `text` when it gives one. */
export const INVARIANTS = [nativeWireParity, providerSpawnSitesListed];
