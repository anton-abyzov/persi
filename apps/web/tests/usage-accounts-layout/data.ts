// Invented Usage > Accounts data (increment 2007): the machines of usage-machines-layout with
// limit readings, plus one address with two subscriptions, a Console key under a subscription's
// address, two accounts on one machine and a machine never seen. Every name and amount is made up.
import type { ServerProvider } from "@specweave-studio/contracts";

import { MACHINES as BASE, NOW, type FixtureMachine } from "../usage-machines-layout/data";

const HOUR = 3_600_000;
const iso = (at: number) => new Date(at).toISOString();
const window = (id: string, kind: string, label: string, usedPercent: number, inHours: number) => ({
  id,
  kind,
  label,
  usedPercent,
  resetsAt: iso(NOW + inHours * HOUR),
});
const digest = (kind: string, fill: string) => `${kind}:sha256:${fill.repeat(64)}`;

function limitsOf(entry: ServerProvider, index: number): object | undefined {
  const who = entry.auth.email;
  if (entry.openModelPreset) return undefined;
  if (entry.driver === "claudeAgent") {
    // The travel laptop's organisation is another subscription than the desktop's.
    const second = who?.startsWith("alex.rowers") === true;
    const team = second && index === 1;
    return {
      checkedAt: iso(NOW - (index === 6 ? 4 : 1) * 60_000 * (index + 2)),
      subscriptionKey: digest("claude", second ? (team ? "b" : "c") : "a"),
      planLabel: second ? (team ? "Team Premium" : "Max 20x") : "Max 20x",
      windows: second
        ? [
            window("five_hour", "session", "Session", team ? 12 : 100, 2),
            window("seven_day", "weekly", "Weekly", team ? 31 : 100, team ? 80 : 26),
          ]
        : [
            window("five_hour", "session", "Session", 48, 3),
            window("seven_day", "weekly", "Weekly", 63, 72),
            window("seven_day_opus", "weekly", "Weekly Opus", 71, 72),
          ],
    };
  }
  if (entry.driver === "codex")
    return {
      checkedAt: iso(NOW - (index + 3) * 60_000),
      quotaPoolId: digest("codex", "d"),
      windows: [window("primary", "weekly", "Weekly", 22, 110)],
    };
  if (entry.driver === "antigravity")
    return { checkedAt: iso(NOW - 5 * HOUR), windows: [window("w", "weekly", "Weekly", 35, 40)] };
  if (entry.auth.login === "octo-dev")
    return {
      checkedAt: iso(NOW - 60_000),
      windows: [],
      unavailable: { reason: "probeFailed", message: "Could not read limits." },
    };
  return undefined;
}

export const MACHINES: readonly FixtureMachine[] = [
  ...BASE.map((machine, index) => ({
    ...machine,
    providers: [
      ...machine.providers.map((entry) => {
        const usageLimits = limitsOf(entry, index);
        return usageLimits ? ({ ...entry, usageLimits } as unknown as ServerProvider) : entry;
      }),
      // A second Claude account, and a Console key under the first one's address.
      ...(index === 0
        ? [
            {
              ...machine.providers[0]!,
              instanceId: "claudeAgent_console",
              displayName: "Claude Console",
              auth: { ...machine.providers[0]!.auth, apiKeyBilling: true, label: "Console" },
            } as unknown as ServerProvider,
            {
              ...machine.providers[0]!,
              instanceId: "claudeAgent_family",
              displayName: "Claude Family",
              auth: {
                status: "authenticated",
                email: "sam.ortiz@example.net",
                label: "Claude Pro",
              },
            } as unknown as ServerProvider,
          ]
        : []),
    ],
  })),
  {
    id: "env-new",
    name: "Attic NAS",
    short: "AN",
    color: "slate",
    connected: false,
    weight: 0,
    providers: [],
  },
];

/** Every address and login in the data. None may reach the page's markup. */
export const SECRETS = [
  ...new Set(MACHINES.flatMap((m) => m.providers.flatMap((p) => p.auth.email ?? []))),
];
