import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Settings > Machines > Storage with an invented machine (2102): the page and its rows are the
// app's own. A data module keeps its real exports except the ones named here, which come from
// mocks.tsx; a section that is not about cleanup settings or the freed total comes from
// sections.tsx.
const fixture = NodeURL.fileURLToPath(new URL(".", import.meta.url));
const appSource = NodePath.resolve(fixture, "../../src");
const mocks = NodePath.resolve(fixture, "mocks.tsx");
const sections = NodePath.resolve(fixture, "sections.tsx");

/** `whole`: nothing of the real module is loaded. */
interface StandIn {
  readonly from: string;
  readonly names: ReadonlyArray<string>;
  readonly whole?: boolean;
}
const data = (...names: ReadonlyArray<string>): StandIn => ({ from: mocks, names });
const section = (...names: ReadonlyArray<string>): StandIn => ({
  from: sections,
  names,
  whole: true,
});
const standIns: Readonly<Record<string, StandIn>> = {
  "components/settings/SettingsScopeContext": data("useOptionalSettingsScope", "useSettingsScope"),
  "components/settings/useScopedSettings": data(
    "useClearProjectOverrides",
    "useClearScopedSettings",
    "useScopedSettings",
    "useScopedSettingsMixed",
    "useScopedSettingsWriteAllowed",
    "useUpdateScopedSettings",
  ),
  "hooks/useSettings": data("usePrimarySettingsAvailable"),
  "lib/oldAppVersions": data("useCleanOldAppVersions"),
  "state/environments": data(
    "useEnvironment",
    "useEnvironments",
    "usePrimaryEnvironment",
    "usePrimaryEnvironmentId",
  ),
  "state/session": data("readEnvironmentScope", "useEnvironmentScope", "useEnvironmentsWithScope"),
  "components/settings/ActiveThreadCapSetting": section("ActiveThreadCapSetting"),
  "components/settings/InactiveThreadArchiveSetting": section("InactiveThreadArchiveSetting"),
  "components/settings/StorageCleanupPlanSection": section("StorageCleanupPlanSection"),
  "components/settings/StorageReclaimSection": section("StorageReclaimSection"),
};
// Page sections are replaced only on the page itself; anything else that reads them stays real.
const page = NodePath.resolve(appSource, "components/settings/StorageSettings.tsx");
const VIRTUAL = "\0storage-settings:";

export default defineConfig({
  root: fixture,
  plugins: [
    {
      name: "isolated-storage-settings",
      enforce: "pre",
      async resolveId(source, importer) {
        const from = importer?.split("?")[0];
        if (from === undefined || from === mocks || from.startsWith(VIRTUAL)) return;
        if (!source.startsWith("~/") && !source.startsWith(".")) return;
        const target = source.startsWith("~/")
          ? NodePath.resolve(appSource, source.slice(2))
          : NodePath.resolve(NodePath.dirname(from), source);
        const module = NodePath.relative(appSource, target).replace(/\.(tsx?|jsx?)$/, "");
        const standIn = standIns[module];
        if (standIn === undefined || (standIn.from === sections && from !== page)) return;
        return VIRTUAL + module;
      },
      load(id) {
        if (!id.startsWith(VIRTUAL)) return;
        const module = id.slice(VIRTUAL.length);
        const { from, names, whole } = standIns[module]!;
        return [
          `export { ${names.join(", ")} } from ${JSON.stringify(from)};`,
          // A named export wins over the same name from the real module.
          whole ? "" : `export * from ${JSON.stringify(NodePath.resolve(appSource, module))};`,
        ].join("\n");
      },
    },
    react(),
    tailwindcss(),
  ],
  resolve: { alias: { "~": appSource } },
  build: {
    target: "esnext",
    outDir: "../../../../.artifacts/storage-settings/site",
    emptyOutDir: true,
  },
});
