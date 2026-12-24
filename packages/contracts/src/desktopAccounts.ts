import * as Schema from "effect/Schema";

/**
 * Persi accounts signed in side by side in the desktop app (2005). Each runs in a process
 * of its own, so a window only ever sees this list, never another account's data.
 */
export const DesktopAccountProfileSchema = Schema.Struct({
  userId: Schema.String,
  name: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  imageUrl: Schema.NullOr(Schema.String),
});
export type DesktopAccountProfile = typeof DesktopAccountProfileSchema.Type;

export const DesktopAccountSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  imageUrl: Schema.NullOr(Schema.String),
  /** False: the account is on the list and asks for a sign-in when it is opened. */
  signedIn: Schema.Boolean,
  /** The account this window belongs to. */
  current: Schema.Boolean,
  /** The account whose process owns the app: its updates, shortcuts and background service. */
  main: Schema.Boolean,
  /** Threads with new notifications in that account's process. */
  unread: Schema.optionalKey(Schema.Int),
  /**
   * `crashed`: the process ended by itself too often in a short time, so it is not started
   * again until the person chooses the account or the app restarts. Absent otherwise.
   */
  stopped: Schema.optionalKey(Schema.Literal("crashed")),
  /** The environment id of that account's own server on this computer, once it has one. */
  environmentId: Schema.optionalKey(Schema.String),
});
export type DesktopAccount = typeof DesktopAccountSchema.Type;

export const DesktopAccountsStateSchema = Schema.Struct({
  accounts: Schema.Array(DesktopAccountSchema),
  canAdd: Schema.Boolean,
  /** This window was opened by "Add account" and nobody has signed in to it yet. */
  adding: Schema.Boolean,
  /**
   * This window is an extra account's: what exists once per computer (Tailscale Serve, the
   * WSL backend, the background service) belongs to the main account. Absent in the main one.
   */
  extraAccount: Schema.optionalKey(Schema.Boolean),
  /**
   * Why no other account can start now. `service-outdated`: the main account's background
   * service runs a version that does not know other accounts, so its cleanup could stop
   * their processes or delete their files. Absent while they can.
   */
  othersBlocked: Schema.optionalKey(Schema.Literal("service-outdated")),
});
export type DesktopAccountsState = typeof DesktopAccountsStateSchema.Type;

export const DesktopAccountSwitchResultSchema = Schema.Literals([
  "ok",
  /** The list is full, for "Add account". */
  "full",
  "not-found",
  /** The account's process did not start or did not answer; the current window stays. */
  "failed",
  /** No other account starts until the main account's background service is updated. */
  "service-outdated",
]);
export type DesktopAccountSwitchResult = typeof DesktopAccountSwitchResultSchema.Type;

/** Whether this window may use the account that signed in. Anything but `ok` signs it out. */
export const DesktopAccountClaimResultSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ok") }),
  /** The account is on the list already; `accountId` opens it. */
  Schema.Struct({ status: Schema.Literal("elsewhere"), accountId: Schema.String }),
  /** This window belongs to another account; the new one needs "Add account". */
  Schema.Struct({ status: Schema.Literal("separate") }),
]);
export type DesktopAccountClaimResult = typeof DesktopAccountClaimResultSchema.Type;

export interface DesktopAccountsBridge {
  readonly getState: () => Promise<DesktopAccountsState>;
  readonly onState: (listener: (state: DesktopAccountsState) => void) => () => void;
  readonly switchTo: (accountId: string) => Promise<DesktopAccountSwitchResult>;
  /** Opens an empty account window that asks for a sign-in. */
  readonly add: () => Promise<DesktopAccountSwitchResult>;
  /**
   * Asks to use the signed-in account in this window. `previousOwner` is the user id this
   * profile's older data belongs to, when a release before 2005 recorded one.
   */
  readonly claim: (
    profile: DesktopAccountProfile,
    previousOwner: string | null,
  ) => Promise<DesktopAccountClaimResult>;
  readonly signedOut: () => Promise<void>;
  /** Signs the account out and takes it off the list. Its local home stays on disk. */
  readonly remove: (accountId: string) => Promise<void>;
  readonly signOutAll: () => Promise<void>;
  /** This window has to sign out: another window asked for it. */
  readonly onSignOut: (listener: () => void) => () => void;
}
