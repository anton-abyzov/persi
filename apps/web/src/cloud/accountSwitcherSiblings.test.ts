import { describe, expect, it } from "vite-plus/test";

import type { AccountSwitcherState, SwitcherAccount } from "./accountSwitcher";
import { sameComputerAccounts } from "./accountSwitcherSiblings";

const account = (id: string, name: string | null, email: string | null): SwitcherAccount => ({
  id,
  name,
  email,
  imageUrl: null,
  signedIn: true,
  current: false,
  environmentId: `env-${id}`,
});

const state = (accounts: ReadonlyArray<SwitcherAccount>): AccountSwitcherState => ({
  accounts,
  canAdd: true,
  adding: false,
  returnTo: null,
  switchSignsIn: false,
});

describe("sameComputerAccounts", () => {
  it("labels sibling accounts that share a display name by email", () => {
    const labels = sameComputerAccounts(
      state([
        { ...account("main", "Alex Example", "alex@example.com"), current: true },
        account("work", "Alex Example", "alex@work.example"),
        account("client", " alex example ", "alex@client.example"),
        account("other", "Sam Example", "sam@example.com"),
        account("blank", null, null),
      ]),
    );
    expect(Object.fromEntries(labels)).toEqual({
      "env-work": "alex@work.example",
      "env-client": "alex@client.example",
      "env-other": "Sam Example",
      "env-blank": "",
    });
  });
});
