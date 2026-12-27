import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Headless state-matrix fixture for existing project copies (1543): no server, no real disks.
const fixture = NodeURL.fileURLToPath(new URL(".", import.meta.url));
const appSource = NodePath.resolve(fixture, "../../src");
const mocks = NodePath.resolve(fixture, "mocks.tsx");

const stubs = new Set(
  [
    "cloud/useCloudPickerHints",
    "components/chat/composerProviderState",
    "components/handoff/HandOffMachineDialog",
    "components/machineTools/DestinationReadiness",
    "components/settings/RenameMachineDialog",
    "components/settings/useNamedEnvironments",
    "components/settings/useReplacedMachineRecords",
    "components/studio/ConnectLinkedMachine",
    "components/studio/HandoffCopyPreview",
    "components/studio/ProjectLinkDialog",
    "components/studio/ProjectMachineHandoff",
    "components/studio/ProjectSyncDialog",
    "components/studio/RemoteFolderBrowser",
    "components/studio/useProjectSyncMenu",
    "connection/catalog",
    "connection/desktopLocal",
    "connection/runtime",
    "hooks/useProjectCoordinatorHandoff",
    "hooks/useScratchProject",
    "hooks/useSettings",
    "lib/machineLastSeen",
    "rpc/atomRegistry",
    "state/entities",
    "state/environments",
    "state/session",
    "state/sourceControl",
    "state/use-atom-command",
    "studio/awayRequest",
    "studio/grantedAccountMachines",
    "studio/linkRefusals",
    "studio/machineHandoff",
    "studio/machineIdentity",
    "studio/machineNickname",
    "studio/projectLink",
    "studio/projectSync",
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
      name: "isolated-project-copies",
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
    outDir: "../../../../.artifacts/project-copies/site",
    emptyOutDir: true,
  },
});
