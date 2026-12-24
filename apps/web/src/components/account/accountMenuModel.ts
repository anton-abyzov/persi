import { MACHINE_COLOR_IDS, type MachineColorId } from "@specweave-studio/contracts";

/**
 * The one account in the app is Persi, and it is optional. The
 * button shows that account when this window is signed in, and says so plainly
 * when it is not. Only a build without Connect shows just the machine. A Google
 * account connected for agents is an integration on one machine, so it never
 * appears here.
 */
export type ConnectAccount =
  /** The build has no Connect. */
  | { readonly status: "unavailable" }
  /** Clerk is still starting. */
  | { readonly status: "loading" }
  /** Clerk did not start, so this window cannot tell whether it is signed in. */
  | { readonly status: "notLoaded"; readonly linked: boolean }
  | {
      readonly status: "signedOut";
      readonly linked: boolean;
      /** A saved machine can't be reached from this window until it signs in (1417). */
      readonly cutsOff?: boolean;
    }
  | {
      readonly status: "signedIn";
      readonly name: string | null;
      readonly email: string | null;
      /** The account's picture; the initial shows without one. */
      readonly imageUrl?: string | null;
      /**
       * Time left before Clerk ends this sign-in ("1h 40m"), from 24 hours
       * before and only when a saved machine depends on it (1417, AC-11).
       */
      readonly sessionEndsIn?: string;
    };

export interface AccountMenuPresentation {
  /** Shown on the button and read out as "Account: ...". */
  readonly name: string;
  readonly header: string;
  /** Null when this window cannot sign in, or already has and its sign-in is not ending. */
  readonly signIn: { readonly label: string; readonly hint: string } | null;
  /** "warning" while being signed out cuts this window off from a machine. */
  readonly tone?: "warning";
  /** The name the avatar's initial comes from when the button shows a warning instead. */
  readonly avatarName?: string;
}

export function accountMenuPresentation(
  account: ConnectAccount,
  machine: string,
): AccountMenuPresentation {
  switch (account.status) {
    case "unavailable":
      return { name: machine, header: machine, signIn: null };
    case "loading":
      return { name: machine, header: `${machine} · Checking sign-in`, signIn: null };
    case "notLoaded":
      return {
        name: "Sign-in did not load",
        header: `${machine} · Sign-in did not load`,
        signIn: {
          label: "Reload to sign in",
          hint: `This window could not load your Persi account. Reloading tries again.${
            account.linked
              ? " This machine is still linked, so work from your main machine reaches it."
              : ""
          }`,
        },
      };
    case "signedOut":
      if (account.cutsOff === true)
        return {
          name: "Signed out",
          header: `${machine} · Signed out of Persi`,
          tone: "warning",
          signIn: {
            label: "Sign in",
            hint: "Some of your machines can't be reached from this window until you sign in. This machine is not affected.",
          },
        };
      return account.linked
        ? {
            name: "Not signed in",
            header: `${machine} · Linked to Connect`,
            signIn: {
              label: "Sign in here",
              hint: "This machine is linked to Persi, and work from your main machine reaches it without signing in. Sign in here to see and open your other machines from this window.",
            },
          }
        : {
            name: "Not signed in",
            header: `${machine} · Not signed in`,
            signIn: {
              label: "Sign in to Persi",
              hint: "Optional. Sign in to see and open your machines from this window, or to link this machine to Persi. Work from your main machine does not need it.",
            },
          };
    case "signedIn": {
      const label = account.email ?? account.name;
      const header = label ? `${label} · ${machine}` : machine;
      const name = account.name ?? account.email ?? "Persi account";
      if (account.sessionEndsIn !== undefined)
        return {
          name: `Sign-in ends in ${account.sessionEndsIn}`,
          avatarName: name,
          header,
          tone: "warning",
          signIn: {
            label: "Sign in again now",
            hint: "Persi ends every sign-in after 7 days. Signing in again now starts a new one, and this window keeps your machines.",
          },
        };
      return { name, header, signIn: null };
    }
  }
}

/** How an account's avatar is told apart from the others' on the list (2005). */
export interface AccountMark {
  /** One letter, or two when another account starts with the same one. */
  readonly initials: string;
  /** A palette hue no other account on the list wears (`[data-machine-color]`). */
  readonly color: MachineColorId;
}

const firstLetter = (text: string) => text.match(/[\p{L}\p{N}]/u)?.[0]?.toUpperCase() ?? "?";

/** "Alex at Work" gives AW, "side-project@example.com" SP and "fourth@example.com" FO. */
function twoLetters(label: string): string {
  const local = label.includes("@") ? label.slice(0, label.indexOf("@")) : label;
  const words = local.split(/[\s._+-]+/u).filter((word) => /[\p{L}\p{N}]/u.test(word));
  if (words.length >= 2) return firstLetter(words[0]!) + firstLetter(words.at(-1)!);
  const letters = [...(words[0] ?? "")].filter((char) => /[\p{L}\p{N}]/u.test(char));
  return letters
    .slice(0, 2)
    .map((char) => char.toUpperCase())
    .join("");
}

/**
 * Marks for two accounts or more, so "Alex Rivera" and "Alex at Work" are not
 * two grey "A"s. One account keeps the plain avatar it always had (empty map).
 */
export function accountMarks(
  accounts: ReadonlyArray<{ readonly id: string; readonly label: string }>,
): ReadonlyMap<string, AccountMark> {
  if (accounts.length < 2) return new Map();
  // In list order, so an account keeps its hue when another is added after it.
  const colors = new Map<string, MachineColorId>();
  const taken = new Set<MachineColorId>();
  for (const { id } of accounts) {
    let hash = 0x811c9dc5;
    for (let index = 0; index < id.length; index += 1)
      hash = Math.imul(hash ^ id.charCodeAt(index), 0x01000193);
    const start = (hash >>> 0) % MACHINE_COLOR_IDS.length;
    const color =
      MACHINE_COLOR_IDS.map(
        (_, step) => MACHINE_COLOR_IDS[(start + step) % MACHINE_COLOR_IDS.length]!,
      ).find((candidate) => !taken.has(candidate)) ?? MACHINE_COLOR_IDS[start]!;
    colors.set(id, color);
    taken.add(color);
  }
  const first = accounts.map((account) => firstLetter(account.label));
  return new Map(
    accounts.map((account, index) => {
      const shared = first.filter((letter) => letter === first[index]).length > 1;
      const initials = shared ? twoLetters(account.label) || first[index]! : first[index]!;
      return [account.id, { initials, color: colors.get(account.id) ?? "slate" }] as const;
    }),
  );
}
