import {
  DesktopAccountClaimResultSchema,
  DesktopAccountProfileSchema,
  DesktopAccountsStateSchema,
  DesktopAccountSwitchResultSchema,
} from "@specweave-studio/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Messages between the hub (the main account's process) and the process of an extra account,
 * over Node's IPC pipe. Both sides drop what they cannot read, so a message from a different
 * build is ignored instead of acted on.
 */
export const AccountWindowPlacement = Schema.Struct({
  x: Schema.Int,
  y: Schema.Int,
  width: Schema.Int,
  height: Schema.Int,
  maximized: Schema.Boolean,
  fullScreen: Schema.Boolean,
});
export type AccountWindowPlacement = typeof AccountWindowPlacement.Type;

export const AccountRequest = Schema.Union([
  Schema.TaggedStruct("switch", { accountId: Schema.String }),
  Schema.TaggedStruct("add", {}),
  Schema.TaggedStruct("claim", {
    profile: DesktopAccountProfileSchema,
    previousOwner: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("signed-out", {}),
  Schema.TaggedStruct("remove", { accountId: Schema.String }),
  Schema.TaggedStruct("sign-out-all", {}),
  /** Something in a hidden account needs its window: a clicked notification, a link. */
  Schema.TaggedStruct("reveal", {}),
  /** The person quit the app from this account's process. */
  Schema.TaggedStruct("quit-all", {}),
]);
export type AccountRequest = typeof AccountRequest.Type;

export const AccountResponse = Schema.Union([
  Schema.TaggedStruct("done", {}),
  Schema.TaggedStruct("switched", { result: DesktopAccountSwitchResultSchema }),
  Schema.TaggedStruct("claimed", { result: DesktopAccountClaimResultSchema }),
]);
export type AccountResponse = typeof AccountResponse.Type;

export const HubMessage = Schema.Union([
  Schema.TaggedStruct("state", { state: DesktopAccountsStateSchema }),
  /** Null leaves the window where it is. */
  Schema.TaggedStruct("show", { placement: Schema.NullOr(AccountWindowPlacement) }),
  Schema.TaggedStruct("hide", {}),
  /** A `studio://` link the system gave to the hub. */
  Schema.TaggedStruct("link", { url: Schema.String }),
  /** Ends this account's sign-in on this computer. */
  Schema.TaggedStruct("sign-out", {}),
  Schema.TaggedStruct("stop", {}),
  /** Asks for a hold on new work; answered with `idle-held`. */
  Schema.TaggedStruct("idle-hold", { request: Schema.Int }),
  Schema.TaggedStruct("idle-release", {}),
  Schema.TaggedStruct("response", { request: Schema.Int, response: AccountResponse }),
]);
export type HubMessage = typeof HubMessage.Type;

export const ChildMessage = Schema.Union([
  /** The account's window can be shown. */
  Schema.TaggedStruct("ready", {}),
  Schema.TaggedStruct("shown", {}),
  Schema.TaggedStruct("placed", { placement: AccountWindowPlacement }),
  /** The account's last window was closed; off macOS the app then lives in the tray. */
  Schema.TaggedStruct("windows-closed", {}),
  Schema.TaggedStruct("waiting-for-link", { waiting: Schema.Boolean }),
  Schema.TaggedStruct("unread", { count: Schema.Int }),
  Schema.TaggedStruct("idle-held", { request: Schema.Int, idle: Schema.Boolean }),
  Schema.TaggedStruct("request", { request: Schema.Int, body: AccountRequest }),
]);
export type ChildMessage = typeof ChildMessage.Type;

const decodeHub = Schema.decodeUnknownOption(HubMessage);
const decodeChild = Schema.decodeUnknownOption(ChildMessage);
export const readHubMessage = (raw: unknown): HubMessage | null => Option.getOrNull(decodeHub(raw));
export const readChildMessage = (raw: unknown): ChildMessage | null =>
  Option.getOrNull(decodeChild(raw));
