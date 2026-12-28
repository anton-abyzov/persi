import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// The real Share files dialog and its link forms over an invented machine (2080): no server.
const fixture = NodeURL.fileURLToPath(new URL(".", import.meta.url));
const appSource = NodePath.resolve(fixture, "../../src");
const mocks = NodePath.resolve(fixture, "mocks.tsx");
// Everything that would reach a server, a machine, Connect or the router reads these stand-ins.
const stubs = new Set(
  [
    "cloud/connectAccountState",
    "cloud/primaryCloudLinkState",
    "connection/runtime",
    "localApi",
    "localEnvironment",
    "state/entities",
    "state/environments",
    "state/presentation",
    "state/server",
    "state/session",
    "state/use-atom-command",
    "studio/shareBundles",
  ].map((path) => NodePath.resolve(appSource, path)),
);
const stubPackages = new Set([
  "@effect/atom-react",
  "@specweave-studio/client-runtime/state/runtime",
  "@tanstack/react-router",
]);
export default defineConfig({
  root: fixture,
  plugins: [
    {
      name: "isolated-share-dialog",
      enforce: "pre",
      resolveId(source, importer) {
        if (!importer || importer === mocks) return;
        if (stubPackages.has(source)) return mocks;
        const target = source.startsWith("~/")
          ? NodePath.resolve(appSource, source.slice(2))
          : source.startsWith(".")
            ? NodePath.resolve(NodePath.dirname(importer), source)
            : source;
        if (stubs.has(target.replace(/\.(tsx?|jsx?)$/, ""))) return mocks;
      },
    },
    react(),
    tailwindcss(),
  ],
  resolve: { alias: { "~": appSource } },
  build: {
    target: "esnext",
    outDir: "../../../../.artifacts/share-dialog/site",
    emptyOutDir: true,
  },
});
