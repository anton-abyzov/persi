/**
 * Minify options for the server and desktop bundles (tsdown `minify`, passed to Rolldown's Oxc
 * minifier). Function and class names stay as written: error names, `constructor.name` checks
 * and stack frames keep reading the same. Property names are never mangled. Rolldown's
 * `output.keepNames` stays off, so no `__name` helper is added to functions whose source text
 * is sent elsewhere (Playwright `evaluate`, `contextBridge.executeInMainWorld`).
 */
export const BUNDLE_MINIFY = {
  compress: { keepNames: { function: true, class: true } },
  mangle: { keepNames: { function: true, class: true } },
} as const;

/**
 * A minified chunk keeps no module path comments, so the inlined-package scan reads the module
 * paths from the chunk's source map instead, one `// <path>` line per source.
 */
export function moduleMarkersFromSourceMap(sourceMapJson: string): string {
  let sources: unknown;
  try {
    sources = (JSON.parse(sourceMapJson) as { sources?: unknown }).sources;
  } catch {
    return "";
  }
  if (!Array.isArray(sources)) return "";
  return sources
    .filter((source): source is string => typeof source === "string" && !/\s/.test(source))
    .map((source) => `// ${source}`)
    .join("\n");
}
