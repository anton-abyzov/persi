// Usage > Accounts on invented data (increment 2007), wired the way UsageAccountsSection wires it.
// Query: ?scene=loaded|reading|failed&theme=light|dark&machine=<id>
import { usageAccountKey } from "@specweave-studio/shared/usageAccountKey";
import { mergeMachineShare, shareMachineInput } from "@specweave-studio/shared/usageMachineShare";
import { useState } from "react";
import { createRoot } from "react-dom/client";

import { UsageAccounts } from "../../src/components/usage/accounts/UsageAccounts";
import { buildAccountsOverview } from "../../src/components/usage/accounts/accountsModel";
import { machineReadState } from "../../src/components/usage/machines/machineReadState";
import { KEPT_REPORT, NOW, SINCE_DAY, UNTIL_DAY, reportOf } from "../usage-machines-layout/data";
import { MACHINES, SECRETS } from "./data";
import "./fixture.css";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
for (const element of [document.documentElement, document.body]) {
  element.style.background = "var(--background)";
}
const scene = params.get("scene") ?? "loaded";
const silent = (index: number) => scene === "reading" || (scene === "failed" && index === 1);

const inputs = MACHINES.map((machine, index) =>
  shareMachineInput({
    machineId: machine.id,
    name: machine.name,
    connected: machine.connected,
    canReport: true,
    permitted: true,
    heldAccountKeys: machine.providers.map((entry) => usageAccountKey(entry)),
    answer: !machine.connected
      ? null
      : silent(index)
        ? scene === "failed"
          ? "failed"
          : null
        : reportOf(machine, index),
    kept: machine.id === "env-cloud" ? KEPT_REPORT : null,
    summary: null,
  }),
);
const states = new Map(
  inputs.map((input, index) => [
    input.machineId,
    machineReadState(input, {
      connected: MACHINES[index]!.connected,
      reading: scene === "reading" && MACHINES[index]!.connected,
    }),
  ]),
);
const share = mergeMachineShare(inputs, {
  sinceDay: SINCE_DAY,
  untilDay: UNTIL_DAY,
  periodEndMs: NOW,
});
const overview = buildAccountsOverview({
  machines: MACHINES.map((machine, index) => ({
    machineId: machine.id,
    name: machine.name,
    connected: machine.connected,
    providers: machine.providers,
    report: inputs[index]!.report,
    state: states.get(machine.id),
  })),
  share,
  now: NOW,
});
Object.assign(window, {
  secrets: SECRETS,
  reportedTokens: share.subscriptions.reduce((sum, entry) => sum + entry.total.tokens, 0),
});
const identities = (machineId: string) => {
  const machine = MACHINES.find((entry) => entry.id === machineId);
  return { name: machine?.name ?? machineId, short: "?", color: machine?.color ?? "slate" };
};
const named = (kind: string) =>
  inputs.filter((i) => states.get(i.machineId)?.kind === kind).map((i) => i.name);

function Harness() {
  const [drivers, setDrivers] = useState<ReadonlySet<string>>(new Set());
  const machine = params.get("machine");
  return (
    <div className="mx-auto flex max-w-[64rem] flex-col p-4" data-fixture-ready>
      <UsageAccounts
        overview={overview}
        identityOf={identities}
        now={NOW}
        rangeLabel="30 days"
        drivers={drivers}
        onDriversChange={setDrivers}
        machineIds={machine ? new Set([machine]) : null}
        reading={named("reading")}
        failed={named("failed")}
        onRetry={() => {}}
      />
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<Harness />);
