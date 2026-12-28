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
  ].map((path) => NodePath.resolve(appSource, path)),
);
// Only the line's own file reads the stand-ins; anything else it pulls in stays real.
const container = NodePath.resolve(appSource, "components/screenShare/MachineScreenReadiness.tsx");
export default defineConfig({
  root: fixture,
  plugins: [
    {
      name: "isolated-screen-share",
      enforce: "pre",
      resolveId(source, importer) {
        if (!importer || importer.split("?")[0] !== container) return;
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
