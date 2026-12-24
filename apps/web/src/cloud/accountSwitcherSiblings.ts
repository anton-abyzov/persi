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
  const next = new Map<string, string>();
  for (const account of state.accounts) {
    if (account.current || account.environmentId === undefined) continue;
    next.set(account.environmentId, account.name?.trim() || account.email?.trim() || "");
  }
  return next.size === 0 ? NONE : next;
}

const sameMaps = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>) =>
  a.size === b.size && [...a].every(([id, label]) => b.get(id) === label);

export const sameComputerAccountsAtom = Atom.make((get): ReadonlyMap<string, string> => {
  const switcher = getAccountSwitcher();
  if (switcher === null || switcher.kind !== "desktop") return NONE;
  get.addFinalizer(switcher.subscribe(() => get.refreshSelf()));
  const next = sameComputerAccounts(switcher.getState());
  const previous = Option.getOrNull(get.self<ReadonlyMap<string, string>>());
  return previous !== null && sameMaps(previous, next) ? previous : next;
}).pipe(Atom.withLabel("same-computer-accounts"));

export const useSameComputerAccounts = (): ReadonlyMap<string, string> =>
  useAtomValue(sameComputerAccountsAtom);
