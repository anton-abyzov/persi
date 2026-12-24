import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
const fixture = NodeURL.fileURLToPath(new URL(".", import.meta.url));
const appSource = NodePath.resolve(fixture, "../../src");
const stubs = NodePath.join(fixture, "stubs.tsx");
// What the card reads from the running app (links, the reader, sharing, the page itself).
const stubbed = new Set(
  [
    "assets/assetUrls",
    "state/filesystem",
    "viewerOverlayStore",
    "rightPanelStore",
    "components/shareBundles/ShareDialog",
    "components/files/BrowserDocumentFrame",
  ].map((name) => NodePath.join(appSource, name)),
);
export default defineConfig({
  root: fixture,
  plugins: [
    {
      name: "report-card-fixture-stubs",
      enforce: "pre",
      resolveId(source, importer) {
        if (!importer || importer === stubs) return;
        const target = source.startsWith("~/")
          ? NodePath.join(appSource, source.slice(2))
          : source.startsWith(".")
            ? NodePath.resolve(NodePath.dirname(importer), source)
            : // The "~" alias may already have made the path absolute.
              source.startsWith(appSource + NodePath.sep)
              ? source
              : null;
        if (target !== null && stubbed.has(target.replace(/\.(tsx?|jsx?)$/, ""))) return stubs;
      },
    },
    react(),
    tailwindcss(),
  ],
  resolve: { alias: { "~": appSource } },
  build: {
    target: "esnext",
    outDir: "../../../../.artifacts/report-card-layout/site",
    emptyOutDir: true,
  },
});
