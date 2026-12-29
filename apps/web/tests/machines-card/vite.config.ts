import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Settings > Machines with invented machines (2081): the page, its card and the sheet are the
// app's own. A data module keeps its real exports except the ones named here, which come from
// mocks.tsx; a page section that is not about other machines comes from sections.tsx.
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
const CLERK = "@clerk/react";
const standIns: Readonly<Record<string, StandIn>> = {
  [CLERK]: data("useAuth", "useClerk"),
  "cloud/accountSwitcherSiblings": data("sameComputerAccountsAtom", "useSameComputerAccounts"),
  "cloud/dpop": data("readStoredBrowserDpopKey"),
  "cloud/publicConfig": data("hasCloudPublicConfig"),
  "components/screenShare/screenShareBrowser": data("askMachineToSetUp", "readMachineReadiness"),
  "components/ThreadTerminalDrawer": data("TerminalViewport"),
  "components/settings/useAvailableSettingsSearchItems": data("useAvailableSettingsSearchItems"),
  "components/studio/shell/HostLimits": data("useHostLimitBlocks"),
  "connection/catalog": data("environmentCatalog"),
  "state/entities": data("useProjects", "useServerConfigs", "useThreadShells"),
  "state/environments": data(
    "useEnvironment",
    "useEnvironments",
    "usePrimaryEnvironment",
    "usePrimaryEnvironmentId",
    "useRelayEnvironmentDiscovery",
  ),
  "state/server": data("environmentServerConfigsAtom", "serverEnvironment"),
  "state/session": data("readEnvironmentScope", "useEnvironmentScope", "useEnvironmentsWithScope"),
  "state/use-atom-command": data("useAtomCommand"),
  "studio/fleet": data(
    "allowIncomingStudioFleetWorkers",
    "allowStudioFleetWorkers",
    "askMachineToAllow",
    "changeMachineWorkGrant",
    "declineMachineAsk",
    "readStudioFleetSnapshot",
    "removeStudioFleetMachine",
    "stopStudioFleetWorkers",
    "useMachineWorkGrants",
    "usePrimaryFleetSnapshot",
    "useStudioFleet",
  ),
  "components/away/AwayAccessRequests": section("AwayAccessRequestsAll"),
  "components/devices/ConnectDeviceHosts": section("RemoteWaitingDevices"),
  "components/screenShare/ScreenShareSettings": section("ScreenShareSettings"),
  "components/settings/AccountJoinCard": section("AccountJoinCard"),
  "components/settings/CloudEnvironmentsSection": section("CloudEnvironmentsSection"),
  "components/settings/CommandLineCard": section("CommandLineCard"),
  "components/settings/ConnectDevicesSection": section("ConnectDevicesSection"),
  "components/settings/ConnectionsSettings": section("ConnectionsSettings"),
  "components/settings/HandoffModeSettings": section("HandoffModeSettings"),
  "components/settings/MachineSummary": {
    from: sections,
    names: ["MachineSetupState", "MachineSummary"],
  },
  "components/settings/MachineWorkGrants": section("MachineWorkGrants"),
  "components/settings/PhoneConnectSettings": section(
    "isPhoneConnectShown",
    "PhoneConnectSettings",
  ),
  "components/settings/ThisMachineAdvanced": section("ThisMachineAdvanced"),
  "components/settings/WaitingJoinCodes": section("WaitingJoinCodes"),
};
// Page sections are replaced only on the page itself; anything else that reads them stays real.
const page = NodePath.resolve(appSource, "components/settings/MachinesSettings.tsx");
const VIRTUAL = "\0machines-card:";

export default defineConfig({
  root: fixture,
  plugins: [
    {
      name: "isolated-machines-card",
      enforce: "pre",
      async resolveId(source, importer) {
        const from = importer?.split("?")[0];
        if (from === undefined || from === mocks || from.startsWith(VIRTUAL)) return;
        if (source === CLERK && from.startsWith(appSource)) return VIRTUAL + CLERK;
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
        const real = module === CLERK ? module : NodePath.resolve(appSource, module);
        return [
          `export { ${names.join(", ")} } from ${JSON.stringify(from)};`,
          // A named export wins over the same name from the real module.
          whole ? "" : `export * from ${JSON.stringify(real)};`,
        ].join("\n");
      },
    },
    react(),
    tailwindcss(),
  ],
  resolve: { alias: { "~": appSource } },
  build: {
    target: "esnext",
    outDir: "../../../../.artifacts/machines-card/site",
    emptyOutDir: true,
  },
});
