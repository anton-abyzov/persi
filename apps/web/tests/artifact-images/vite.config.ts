import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
const fixture = NodeURL.fileURLToPath(new URL(".", import.meta.url));
const appSource = NodePath.resolve(fixture, "../../src");
// Only the machine connection, the thread's own data and the chat pane are stand-ins.
const stubs = new Map([
  [NodePath.resolve(appSource, "connection/runtime"), NodePath.resolve(fixture, "machine.ts")],
  [NodePath.resolve(appSource, "state/entities"), NodePath.resolve(fixture, "thread.ts")],
  [NodePath.resolve(appSource, "components/ChatView"), NodePath.resolve(fixture, "chat.tsx")],
]);
export default defineConfig({
  root: fixture,
  plugins: [
    {
      name: "artifact-images-stand-ins",
      enforce: "pre",
      resolveId(source, importer) {
        if (!importer || importer.startsWith(fixture)) return;
        const target = source.startsWith("~/")
          ? NodePath.resolve(appSource, source.slice(2))
          : source.startsWith(".")
            ? NodePath.resolve(NodePath.dirname(importer), source)
            : source;
        return stubs.get(target.replace(/\.(tsx?|jsx?)$/, ""));
      },
    },
    react(),
    tailwindcss(),
  ],
  resolve: { alias: { "~": appSource } },
  build: {
    target: "esnext",
    outDir: "../../../../.artifacts/artifact-images/site",
    emptyOutDir: true,
  },
});
