import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// The real dialogs and card that connect a phone, over an invented machine (2086): no server.
const fixture = NodeURL.fileURLToPath(new URL(".", import.meta.url));
const appSource = NodePath.resolve(fixture, "../../src");
const mocks = NodePath.resolve(fixture, "mocks.tsx");
// Only these screens read the stand-ins; everything they draw with stays real.
const screens = new Set(
  ["AddDeviceDialog", "PairPhoneSettings", "PhoneConnectSettings"].map((name) =>
    NodePath.resolve(appSource, `components/settings/${name}.tsx`),
  ),
);
const stubs = new Set(
  [
    "cloud/publicConfig",
    "components/settings/PhoneDevicesSettings",
    "environments/primary",
    "state/environments",
    "studio/machineNickname",
  ].map((path) => NodePath.resolve(appSource, path)),
);
export default defineConfig({
  root: fixture,
  plugins: [
    {
      name: "isolated-connect-phone",
      enforce: "pre",
      resolveId(source, importer) {
        if (!importer || !screens.has(importer.split("?")[0]!)) return;
        const target = source.startsWith("~/")
          ? NodePath.resolve(appSource, source.slice(2))
          : source.startsWith(".")
            ? NodePath.resolve(NodePath.dirname(importer), source)
            : source;
        if (stubs.has(target)) return mocks;
      },
    },
    react(),
    tailwindcss(),
  ],
  resolve: { alias: { "~": appSource } },
  build: {
    target: "esnext",
    outDir: "../../../../.artifacts/connect-phone/site",
    emptyOutDir: true,
  },
});
