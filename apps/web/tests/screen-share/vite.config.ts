import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
const fixture = NodeURL.fileURLToPath(new URL(".", import.meta.url));
const appSource = NodePath.resolve(fixture, "../../src");
const mocks = NodePath.resolve(fixture, "mocks.tsx");
// What the card's screen line reads from the app and from the other machine. The reminder needs
// none of this: it reads only the desktop bridge, which main.tsx puts on the window.
const stubs = new Set(
  [
    "cloud/dpop",
    "components/screenShare/screenShareBrowser",
    "components/ui/toast",
    "state/entities",
    "state/environments",
  ].map((path) => NodePath.resolve(appSource, path)),
);
// Only the line's own files read the stand-ins; anything else they pull in stays real.
const containers = new Set(
  ["MachineScreenReadiness.tsx", "useMachineReadiness.ts"].map((file) =>
    NodePath.resolve(appSource, "components/screenShare", file),
  ),
);
export default defineConfig({
  root: fixture,
  plugins: [
    {
      name: "isolated-screen-share",
      enforce: "pre",
      resolveId(source, importer) {
        if (!importer || !containers.has(importer.split("?")[0]!)) return;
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
    outDir: "../../../../.artifacts/screen-share/site",
    emptyOutDir: true,
  },
});
