import {
  DesktopOpenAtLoginActionSchema,
  DesktopOpenAtLoginStateSchema,
} from "@specweave-studio/contracts";
import * as Schema from "effect/Schema";

import { applyOpenAtLoginHere } from "../../app/openAtLogin.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const openAtLogin = makeIpcMethod({
  channel: IpcChannels.OPEN_AT_LOGIN_CHANNEL,
  payload: DesktopOpenAtLoginActionSchema,
  result: Schema.NullOr(DesktopOpenAtLoginStateSchema),
  handler: applyOpenAtLoginHere,
});
