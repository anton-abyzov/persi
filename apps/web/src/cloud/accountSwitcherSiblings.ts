import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { type AccountSwitcherState, getAccountSwitcher } from "./accountSwitcher";

const NONE: ReadonlyMap<string, string> = new Map();

/**
 * This computer's other Persi accounts in the desktop app, by the environment id of each
 * one's own server, with the label the switcher shows for it. Their servers run on the same
 * computer under the same computer name, so the machine list tells them apart by account.
 * An account with no name or email is still listed, with an empty label, so it is never
 * offered as an old record.
 */
export function sameComputerAccounts(state: AccountSwitcherState): ReadonlyMap<string, string> {
  const siblings = state.accounts.flatMap((account) =>
    account.current || account.environmentId === undefined
      ? []
      : [{ ...account, environmentId: account.environmentId }],
  );
  if (siblings.length === 0) return NONE;
  // Accounts that share a display name (personal and work, both under one person's
  // name) are labelled by email, so their machine rows read differently.
  const names = new Map<string, number>();
  for (const account of siblings) {
    const name = account.name?.trim().toLowerCase();
    if (name) names.set(name, (names.get(name) ?? 0) + 1);
  }
  const next = new Map<string, string>();
  for (const account of siblings) {
    const name = account.name?.trim() ?? "";
    const email = account.email?.trim() ?? "";
    const shared = name !== "" && (names.get(name.toLowerCase()) ?? 0) > 1;
    next.set(account.environmentId, (shared && email) || name || email);
  }
  return next;
}

const sameMaps = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>) =>
  a.size === b.size && [...a].every(([id, label]) => b.get(id) === label);

export const sameComputerAccountsAtom = Atom.make((get): ReadonlyMap<string, string> => {
  const switcher = getAccountSwitcher();
  if (switcher === null || switcher.kind !== "desktop") return NONE;
  // Each read subscribes anew and the refresh runs at once, so only the latest one acts.
  let live = true;
  const unsubscribe = switcher.subscribe(() => {
    if (live) get.refreshSelf();
  });
  get.addFinalizer(() => {
    live = false;
    unsubscribe();
  });
  const next = sameComputerAccounts(switcher.getState());
  const previous = Option.getOrNull(get.self<ReadonlyMap<string, string>>());
  return previous !== null && sameMaps(previous, next) ? previous : next;
}).pipe(Atom.withLabel("same-computer-accounts"));

export const useSameComputerAccounts = (): ReadonlyMap<string, string> =>
  useAtomValue(sameComputerAccountsAtom);
