/**
 * During the season, one row in the sidebar offers New Year mode.
 *
 * "Turn on" is a person's approval of the exact mod this window was told
 * about, through the same call as Settings > Mods. The row goes away for good
 * once the mod was approved or turned off, or the row was dismissed here.
 */
import { AuthSettingsWriteScope } from "@specweave-studio/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@specweave-studio/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { SnowflakeIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { toastManager } from "../../components/ui/toast";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useTx } from "../../i18n";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentCardAnswerPresence, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useModsList } from "../ModsHost";
import { useWinterSeason, WINTER_SEASON } from "./season";

const NEW_YEAR_MOD = "new-year";
const DISMISSED_KEY = "studio:new-year-suggestion-dismissed";

function Suggestion() {
  const tx = useTx();
  const environmentId = usePrimaryEnvironmentId();
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const isPerson = useEnvironmentCardAnswerPresence(environmentId) === "person";
  const { data, refresh } = useModsList(environmentId);
  const approveMod = useAtomCommand(serverEnvironment.approveMod, { reportFailure: false });
  // The season it was dismissed in, so extending the season does not ask again.
  const [dismissedIn, setDismissedIn] = useLocalStorage(DISMISSED_KEY, "", Schema.String);
  const [busy, setBusy] = useState(false);

  // One press approves it here without a list of permissions, so it must ask for none.
  const mod = data?.mods.find(
    (entry) =>
      entry.name === NEW_YEAR_MOD && entry.starter === true && entry.permissions.length === 0,
  );
  const sha256 = mod?.status === "pending" ? mod.sha256 : undefined;
  if (
    environmentId === null ||
    sha256 === undefined ||
    !canWrite ||
    !isPerson ||
    dismissedIn === WINTER_SEASON.from
  ) {
    return null;
  }

  const turnOn = async () => {
    setBusy(true);
    try {
      const result = await approveMod({ environmentId, input: { name: NEW_YEAR_MOD, sha256 } });
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: tx("New Year mode is on"),
          description: tx("Turn it off any time in Settings > Mods."),
        });
      } else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: tx("Could not turn on New Year mode"),
          ...(failure instanceof Error ? { description: failure.message } : {}),
        });
      }
    } finally {
      setBusy(false);
      refresh();
    }
  };

  return (
    <div
      data-new-year-suggestion=""
      className="flex min-h-7 items-center gap-1.5 rounded-lg px-2 text-2xs leading-4 text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0"
    >
      <SnowflakeIcon aria-hidden />
      <span className="min-w-0 flex-1 truncate">{tx("New Year mode")}</span>
      <button
        type="button"
        disabled={busy}
        className="cursor-pointer rounded-sm px-1 font-medium text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60 pointer-coarse:min-h-10 pointer-coarse:px-2"
        onClick={() => void turnOn()}
      >
        {tx("Turn on")}
      </button>
      <button
        type="button"
        aria-label={tx("Dismiss New Year mode")}
        className="cursor-pointer rounded-sm p-0.5 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:p-3"
        onClick={() => setDismissedIn(WINTER_SEASON.from)}
      >
        <XIcon aria-hidden />
      </button>
    </div>
  );
}

export function NewYearSuggestion() {
  return useWinterSeason() ? <Suggestion /> : null;
}
