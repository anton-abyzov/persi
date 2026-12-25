import type { Plugin } from "vite-plus";

/**
 * Components that hold lists of thousands of threads or messages, by source file.
 * The React Compiler keeps what an update did not change in them. One it cannot
 * handle it leaves as written, without a warning, and every list in it is then
 * built again for each thread, provider or machine update.
 */
export const COMPILED_COMPONENTS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "/src/components/ChatMarkdown.tsx": ["ChatMarkdown", "useChatMarkdownState"],
  "/src/components/studio/CoordinatorConversation.tsx": [
    "CoordinatorConversation",
    "CoordinatorMessageRow",
  ],
  "/src/components/studio/ProjectWorkspaceSurface.tsx": ["ProjectWorkspaceSurface"],
  "/src/components/studio/shell/StudioSidebar.tsx": ["StudioSidebar"],
  "/src/components/studio/shell/ThreadsPane.tsx": ["ThreadsPane"],
};

/** The part of a React Compiler log event this check reads. */
interface CompilerEvent {
  readonly kind: string;
  readonly fnName?: string | null;
  readonly fnLoc?: { readonly start: { readonly line: number } } | null;
  readonly detail?: {
    readonly reason?: string;
    readonly options?: { readonly reason?: string };
  };
}

/** Fails a web build in which the React Compiler skipped one of these components. */
export function compiledComponentsCheck(components = COMPILED_COMPONENTS) {
  const compiled = new Set<string>();
  const skipped = new Map<string, Set<string>>();
  const sourceOf = (file: string | null) =>
    Object.keys(components).find((source) => file?.replaceAll("\\", "/").endsWith(source));
  const missing = () =>
    Object.entries(components).flatMap(([source, names]) =>
      names
        .filter((name) => !compiled.has(`${source}:${name}`))
        .map((name) =>
          [`${name} in apps/web${source}`, ...(skipped.get(source) ?? [])].join("\n    "),
        ),
    );
  return {
    logger: {
      logEvent(file: string | null, event: CompilerEvent) {
        const source = sourceOf(file);
        if (source === undefined) return;
        if (event.kind === "CompileSuccess") compiled.add(`${source}:${event.fnName}`);
        if (event.kind !== "CompileError") return;
        const reason = event.detail?.options?.reason ?? event.detail?.reason;
        const reasons = skipped.get(source) ?? new Set();
        skipped.set(source, reasons.add(`function at line ${event.fnLoc?.start.line}: ${reason}`));
      },
    },
    plugin: {
      name: "studio-compiled-components",
      apply: "build",
      transform(code, id) {
        // A file that opts out as a whole still logs a success for each of its functions.
        const source = sourceOf(id);
        if (source !== undefined && !code.includes("react/compiler-runtime"))
          this.error(`The React Compiler left apps/web${source} as written.`);
      },
      buildEnd(error) {
        const names = error ? [] : missing();
        if (names.length > 0)
          this.error(
            `The React Compiler skipped components that must stay compiled (apps/web/vite/compiledComponents.ts):\n  ${names.join("\n  ")}`,
          );
      },
    } satisfies Plugin,
  };
}
