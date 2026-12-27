import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// The real copy dialogs and machine menu over invented machines (2038): no server, no accounts.
const fixture = NodeURL.fileURLToPath(new URL(".", import.meta.url));
const appSource = NodePath.resolve(fixture, "../../src");
const mocks = NodePath.resolve(fixture, "mocks.tsx");
// Everything that would reach a server, a machine or the router reads these stand-ins.
const stubs = new Set(
  [
    "cloud/useCloudPickerHints",
    "components/chat/composerProviderState",
    "components/machineTools/DestinationReadiness",
    "components/settings/RenameMachineDialog",
    "components/settings/useNamedEnvironments",
    "components/studio/HandoffCopyPreview",
    "components/studio/ProjectLinkDialog",
    "components/studio/ProjectMachineHandoff",
    "components/studio/ProjectSyncDialog",
    "components/studio/RemoteFolderBrowser",
    "connection/catalog",
    "connection/desktopLocal",
    "connection/runtime",
    "hooks/useProjectCoordinatorHandoff",
    "hooks/useScratchProject",
    "hooks/useSettings",
    "rpc/atomRegistry",
    "state/entities",
    "state/environments",
    "state/session",
    "state/sourceControl",
    "state/use-atom-command",
    "studio/machineHandoff",
    "studio/machineIdentity",
    "studio/machineNickname",
    "studio/projectLink",
  ].map((path) => NodePath.resolve(appSource, path)),
);
const stubPackages = new Set([
  "@specweave-studio/client-runtime/state/runtime",
  "@tanstack/react-router",
]);
export default defineConfig({
  root: fixture,
  plugins: [
    {
      name: "isolated-copy-link",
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
    outDir: "../../../../.artifacts/copy-link/site",
    emptyOutDir: true,
  },
});
