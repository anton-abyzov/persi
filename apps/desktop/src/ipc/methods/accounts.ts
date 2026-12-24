import {
  DesktopAccountClaimResultSchema,
  DesktopAccountProfileSchema,
  DesktopAccountsStateSchema,
  DesktopAccountSwitchResultSchema,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { DesktopAccounts } from "../../accounts/DesktopAccounts.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const installAccounts = Effect.fn("desktop.ipc.installAccounts")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const accounts = yield* DesktopAccounts;
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.ACCOUNTS_GET_STATE_CHANNEL,
      payload: Schema.Void,
      result: DesktopAccountsStateSchema,
      handler: () => accounts.state,
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.ACCOUNTS_SWITCH_CHANNEL,
      payload: Schema.String,
      result: DesktopAccountSwitchResultSchema,
      handler: accounts.switchTo,
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.ACCOUNTS_ADD_CHANNEL,
      payload: Schema.Void,
      result: DesktopAccountSwitchResultSchema,
      handler: () => accounts.add,
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.ACCOUNTS_CLAIM_CHANNEL,
      payload: Schema.Struct({
        profile: DesktopAccountProfileSchema,
        previousOwner: Schema.NullOr(Schema.String),
      }),
      result: DesktopAccountClaimResultSchema,
      handler: ({ profile, previousOwner }) => accounts.claim(profile, previousOwner),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.ACCOUNTS_SIGNED_OUT_CHANNEL,
      payload: Schema.Void,
      result: Schema.Void,
      handler: () => accounts.signedOut,
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.ACCOUNTS_REMOVE_CHANNEL,
      payload: Schema.String,
      result: Schema.Void,
      handler: accounts.remove,
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.ACCOUNTS_SIGN_OUT_ALL_CHANNEL,
      payload: Schema.Void,
      result: Schema.Void,
      handler: () => accounts.signOutAll,
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.ACCOUNTS_SIGN_OUT_PENDING_CHANNEL,
      payload: Schema.Void,
      result: Schema.Boolean,
      handler: () => accounts.signOutPending,
    }),
  );
});
