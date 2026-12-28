import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
const fixture = NodeURL.fileURLToPath(new URL(".", import.meta.url));
const appSource = NodePath.resolve(fixture, "../../src");
const mocks = NodePath.resolve(fixture, "mocks.tsx");
// The page's router link and live machine readers read these stand-ins.
const stubs = new Set(
  [
    "env",
    "state/entities",
    "state/environments",
    "studio/machineNickname",
    "studio/unreachableHosts",
    "components/WorkspacePageHeader",
  ].map((path) => NodePath.resolve(appSource, path)),
);
export default defineConfig({
  root: fixture,
  plugins: [
    {
      name: "isolated-thread-route-problem",
      enforce: "pre",
      resolveId(source, importer) {
        // Only the page itself is isolated; the rest of the app keeps its real modules.
        if (!importer?.endsWith("/components/ThreadRouteProblem.tsx")) return;
        if (source === "@tanstack/react-router") return mocks;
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
    outDir: "../../../../.artifacts/thread-route-problem/site",
    emptyOutDir: true,
  },
});
