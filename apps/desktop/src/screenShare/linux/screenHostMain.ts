// @effect-diagnostics globalTimers:off globalDate:off nodeBuiltinImport:off -- A program of its own: timers, clock, socket and exit are its boundary with the system.
/**
 * The Linux screen service's rules as a program (2018), bundled to
 * `screen-host.cjs`: the native broker starts it as the service's own user
 * and hands it one end of a socket pair as file descriptor 3. It is the
 * installed app's executable run as plain Node, so nothing here may need
 * Electron.
 */
import * as NodeNet from "node:net";

import type { HostSocket } from "../ScreenShareHost.ts";
import { LocalServer } from "./localServer.ts";
import { ScreenHostService } from "./screenHostService.ts";
import { attemptsFile, readHostKey, SCREEN_HOST_STATE_DIR, storeFiles } from "./stateFiles.ts";

const BROKER_FD = 3;

const openSocket = (url: string): HostSocket => {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  let closed = false;
  const socket: HostSocket = {
    send: (data) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(typeof data === "string" ? data : new Uint8Array(data));
    },
    close: () => ws.close(),
    onOpen: null,
    onMessage: null,
    onClose: null,
  };
  const done = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    socket.onClose?.(code, reason);
  };
  ws.addEventListener("open", () => socket.onOpen?.());
  ws.addEventListener("message", (event) => {
    const data: unknown = event.data;
    if (typeof data === "string") socket.onMessage?.(data);
    else if (data instanceof ArrayBuffer) socket.onMessage?.(new Uint8Array(data));
  });
  ws.addEventListener("close", (event) => done(event.code, event.reason));
  ws.addEventListener("error", () => done(1006, ""));
  return socket;
};

// Nothing this service writes is for anybody else.
process.umask(0o077);
// The one argument is another folder for its files, for a trial run beside an installed service.
const dir = process.argv[2] ?? SCREEN_HOST_STATE_DIR;
const now = () => Date.now();
const service = new ScreenHostService(
  new NodeNet.Socket({ fd: BROKER_FD, readable: true, writable: true }),
  {
    now,
    after: (ms, run) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
    store: storeFiles(dir, now),
    attempts: attemptsFile(dir),
    server: (uid) => {
      const server = new LocalServer({ uid, key: () => readHostKey(dir) });
      return { target: () => server.target(), attached: () => server.attached() };
    },
    open: openSocket,
    log: (line) => void process.stderr.write(`${line}\n`),
    exit: (code) => process.exit(code),
  },
);
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => void service.stop());
