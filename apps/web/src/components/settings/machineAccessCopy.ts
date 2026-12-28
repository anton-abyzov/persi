import type { StudioFleetWorkers } from "@specweave-studio/contracts/studioFleet";
import type { TranslatePhrase } from "../../i18n";
import { accessLabel } from "../../studio/fleetWorkers";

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

export function workAccessResult(
  from: string,
  to: string,
  grant: WorkAccessResult,
  locale: string,
  tx: TranslatePhrase,
  alreadyAllowed = false,
) {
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
  const level = grant.access ? tx(accessLabel(grant.access)) : tx("Allowed");
  return {
    title: alreadyAllowed
      ? tx("{from} can start work on {to}", { from, to })
      : tx("{from} can now start work on {to}", { from, to }),
    description: lasts ? `${level} · ${lasts}` : level,
  };
}
