import { useAtomValue } from "@effect/atom-react";
import { useEffect, useRef } from "react";

import { browserOwnerSaved, tabUsesTodaysNames } from "../connection/accountNamespace";
import { environmentCatalog } from "../connection/catalog";
import { useAtomCommand } from "../state/use-atom-command";
import {
  deleteLegacyMachineOwners,
  machinesOfOtherAccounts,
  readLegacyMachineOwners,
} from "./legacyMachineOwners";

/**
 * Once per window, after the account is accepted: machines another account
 * saved into today's data on the 1434 build leave this client, with their
 * cached chats and drafts, and 1434's record is deleted (2005, finding 14).
 * Nothing on those machines changes. A removal that fails keeps the record, so
 * the next load tries again. So does a browser that could not save who owns
 * today's names: 1434's record is then the only place that says it.
 */
export function LegacyMachineOwnersUpgrade({ account }: { readonly account: string }) {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const forget = useAtomCommand(environmentCatalog.forget, {
    label: "Remove machines another account saved",
    reportFailure: false,
  });
  const ran = useRef(false);
  useEffect(() => {
    if (ran.current || !catalog.isReady || !tabUsesTodaysNames) return;
    const owners = readLegacyMachineOwners();
    if (owners === null) return;
    ran.current = true;
    const leaving = machinesOfOtherAccounts(owners, account, [...catalog.entries.keys()]);
    void (async () => {
      let removedAll = true;
      for (const environmentId of leaving) {
        const result = await forget(environmentId as Parameters<typeof forget>[0]);
        if (result._tag === "Failure") removedAll = false;
      }
      if (removedAll && browserOwnerSaved()) deleteLegacyMachineOwners();
    })();
  }, [account, catalog, forget]);
  return null;
}
