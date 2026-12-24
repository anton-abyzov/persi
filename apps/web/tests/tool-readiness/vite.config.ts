import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
const fixture = NodeURL.fileURLToPath(new URL(".", import.meta.url));
const appSource = NodePath.resolve(fixture, "../../src");
const mocks = NodePath.resolve(fixture, "mocks.tsx");
// The router, the desktop shell and the overflow view's live readers read these stand-ins.
const stubs = new Set(
  [
    "localApi",
    "state/environments",
    "state/query",
    "state/session",
    "studio/projectWorkspace",
    "teamRules/teamRulesView",
    "components/settings/BrowserExtensionSetup",
    "components/computerUse/ComputerUsePermissions",
    "components/chat/composerEventScope",
  ].map((path) => NodePath.resolve(appSource, path)),
);
const READINESS_IMPORTERS = [
  "/components/chat/ToolReadinessView.tsx",
  "/components/chat/ComposerToolReadiness.tsx",
  "/components/chat/CompactComposerControlsMenu.tsx",
];
export default defineConfig({
  root: fixture,
  plugins: [
    {
      name: "isolated-tool-readiness",
      enforce: "pre",
      resolveId(source, importer) {
        if (!importer || importer === mocks) return;
        // Only the readiness view links; the rest of the app keeps the real router.
        if (source === "@tanstack/react-router" && importer.endsWith("ToolReadinessView.tsx"))
          return mocks;
        const target = source.startsWith("~/")
          ? NodePath.resolve(appSource, source.slice(2))
          : source.startsWith(".")
            ? NodePath.resolve(NodePath.dirname(importer), source)
            : source;
        // Stand in only for the readiness files' own imports, so the rest of
        // the app (the menu's toasts, for one) keeps its real modules.
        if (!READINESS_IMPORTERS.some((name) => importer.endsWith(name))) return;
        if (stubs.has(target.replace(/\.(tsx?|jsx?)$/, ""))) return mocks;
      },
    },
    react(),
    tailwindcss(),
  ],
  resolve: { alias: { "~": appSource } },
  build: {
    target: "esnext",
    outDir: "../../../../.artifacts/tool-readiness/site",
    emptyOutDir: true,
  },
});
