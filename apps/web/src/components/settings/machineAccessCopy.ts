import { formatTime } from "./machineWorkGrants.logic";
import type { StudioWorkGrant, StudioFleetWorkers } from "@specweave-studio/contracts/studioFleet";
import type { TranslatePhrase } from "../../i18n";
import { accessLabel } from "../../studio/fleetWorkers";
import { endOf, extendResult } from "./extendAccess.logic";

export type WorkAccessResult = Pick<StudioFleetWorkers, "access" | "expiresAt" | "renewable">;

// Describe only the change just made. A separate grant might already exist in reverse.
export function reverseUnchanged(from: string, to: string, tx: TranslatePhrase) {
  return tx("Work access from {to} to {from} stays the same.", { from, to });
}

export function managementAccess(from: string, to: string, tx: TranslatePhrase) {
  return tx(
    "{from} uses a management key for {to}. New keys last a year. The key covers terminals, files, settings, sign-ins, access, updates and skills.",
    { from, to },
  );
}

export function secretAccess(tx: TranslatePhrase) {
  return tx(
    "Secret file transfers ask first. A saved OpenAI key for live voice can sync automatically.",
  );
}

// Issuing a management key can lift a stop before the other machine redeems it.
// null means the policy could not be read, undefined means no prior grant.
export function pairingWarnings(
  previous: StudioWorkGrant | null | undefined,
  from: string,
  to: string,
  tx: TranslatePhrase,
): string[] {
  if (previous === null)
    return [
      tx("Could not verify agent access from {from} to {to}.", { from, to }),
      tx("Making a new key can lift a previous stop. Old sessions stay revoked."),
    ];
  if (!previous) return [];
  const limits = [
    previous.owner === "other" ? tx("Someone else's machine") : null,
    previous.projects?.kind === "linked"
      ? tx("Linked projects")
      : previous.projects?.kind === "listed"
        ? tx("Chosen projects")
        : null,
    previous.accounts?.kind === "none"
      ? tx("No sign-ins")
      : previous.accounts?.kind === "listed"
        ? tx("Chosen sign-ins")
        : null,
    previous.endsAt ? tx("until {date}", { date: formatTime(previous.endsAt) }) : null,
  ].filter(Boolean);
  const warnings: string[] = [];
  if (previous.status === "revoked")
    warnings.push(tx("Making a new key can lift a previous stop. Old sessions stay revoked."));
  if (limits.length)
    warnings.push(
      tx("This removes these limits on {to}: {limits}.", {
        to,
        limits: limits.join(" · "),
      }),
    );
  if (previous.owner === "other")
    warnings.push(
      tx(
        "Persi will treat {from} as your own machine. It can forward work from another machine to {to} and may gain permission to manage schedules there.",
        { from, to },
      ),
    );
  return warnings;
}

export function managementPrompt(
  from: string,
  to: string,
  previous: StudioWorkGrant | null | undefined,
  tx: TranslatePhrase,
) {
  const warnings = pairingWarnings(previous, from, to, tx);
  const message = [
    tx("Let {from} manage {to}?", { from, to }),
    managementAccess(from, to, tx),
    ...warnings,
    tx("This gives access to every project and sign-in on {to} and can clear existing limits.", {
      to,
    }),
    tx("Add a management key. You can allow agent work separately."),
    secretAccess(tx),
  ].join("\n");
  return [
    message,
    warnings.length
      ? { variant: "destructive" as const, confirmLabel: tx("Pair and clear limits") }
      : undefined,
  ] as const;
}

export function workAccessResult(
  from: string,
  to: string,
  grant: WorkAccessResult,
  locale: string,
  tx: TranslatePhrase,
  alreadyAllowed = false,
  /** The grant this one replaced, when the press extended access already in force. */
  previous: WorkAccessResult | null = null,
) {
  const level = grant.access ? tx(accessLabel(grant.access)) : tx("Allowed");
  // An extension keeps the level and moves only the end, so it says both ends. The row's
  // own sentence as the title would read as if nothing had happened.
  if (
    previous !== null &&
    !grant.renewable &&
    grant.expiresAt &&
    previous.access === grant.access
  ) {
    const result = extendResult({ here: from, there: to, previous, next: grant, locale }, tx);
    return {
      title: tx("Extended {here}'s access to {there}", { here: from, there: to }),
      description: [
        `${level} · ${tx("until {date}", { date: endOf(grant.expiresAt, locale) })}`,
        result.before,
      ]
        .filter((part) => part !== null)
        .join(" · "),
    };
  }
  const lasts = grant.renewable
    ? tx("renews by itself")
    : grant.expiresAt
      ? tx("until {date}", {
          date: new Date(grant.expiresAt).toLocaleDateString(locale, {
            month: "long",
            day: "numeric",
            year: "numeric",
          }),
        })
      : null;
  return {
    title: alreadyAllowed
      ? tx("{from} can start work on {to}", { from, to })
      : tx("{from} can now start work on {to}", { from, to }),
    description: lasts ? `${level} · ${lasts}` : level,
  };
}
