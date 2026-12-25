// @effect-diagnostics nodeBuiltinImport:off -- A Unix socket, outside any Effect fiber.
/**
 * One connection of a desktop program to the screen service on Linux (2018):
 * says who it is, splits lines, and says once that it is over. A line that is
 * not what the socket allows ends it.
 */
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import type { DesktopRole } from "./brokerMessages.ts";
import {
  DESKTOP_SOCKET_PATH,
  DesktopLineReader,
  encodeDesktopLine,
  type DesktopSocketMessage,
} from "./desktopSocket.ts";
import type { Fields } from "./linkFields.ts";

/** The socket, or what stands in for it in a test. */
export type DesktopStream = NodeStream.Duplex;

export interface DesktopConnection {
  readonly send: (message: DesktopSocketMessage) => void;
  /** Ends it from this side. `closed` is not called then. */
  readonly close: () => void;
}

/** What is written before the socket is connected waits in it, so no one waits for `connect`. */
export const openDesktopSocket = (): DesktopStream => NodeNet.createConnection(DESKTOP_SOCKET_PATH);

export const connectDesktop = (
  role: DesktopRole,
  stream: DesktopStream,
  on: {
    /** Throwing ends the connection, as a bad line does. */
    readonly message: (value: Fields) => void;
    /** Once, when the service or a bad line ended it, or it never came to be. */
    readonly closed: () => void;
  },
): DesktopConnection => {
  const reader = new DesktopLineReader();
  let over = false;
  const close = () => {
    over = true;
    stream.destroy();
  };
  const ended = () => {
    if (over) return;
    close();
    on.closed();
  };
  stream.on("data", (chunk: Uint8Array) => {
    if (over) return;
    try {
      reader.push(chunk, (value) => {
        if (!over) on.message(value);
      });
    } catch {
      ended();
    }
  });
  stream.on("error", ended);
  stream.on("end", ended);
  stream.on("close", ended);
  const send = (message: DesktopSocketMessage) => {
    if (!over) stream.write(encodeDesktopLine(message));
  };
  send({ t: "hello", v: 1, role });
  return { send, close };
};
