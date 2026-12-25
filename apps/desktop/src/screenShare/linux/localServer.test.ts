// @effect-diagnostics nodeBuiltinImport:off -- A key pair made for the test.
/** 2018: where the screen service looks for this machine's own server. */
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import { LocalServer, loopbackListeners } from "./localServer.ts";

const HEAD = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid";
const row = (local: string, uid: number, state = "0A") =>
  `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 1 1`;
const port = (number: number) => number.toString(16).toUpperCase().padStart(4, "0");

describe("this machine's own server", () => {
  it("is looked for only among the user's loopback listeners", () => {
    const table = [
      HEAD,
      row(`0100007F:${port(9000)}`, 1000),
      row(`00000000:${port(9001)}`, 1000),
      row(`0100007F:${port(9002)}`, 1001),
      row(`0100007F:${port(9003)}`, 1000, "01"),
      row(`0A00000A:${port(9004)}`, 1000),
    ].join("\n");
    const six = [HEAD, row(`00000000000000000000000001000000:${port(9005)}`, 1000)].join("\n");
    expect(loopbackListeners([table, six], 1000)).toEqual([
      "127.0.0.1:9000",
      "127.0.0.1:9001",
      "[::1]:9005",
    ]);
  });

  it("goes on to the next one that answers when the last gave no link", async () => {
    const { privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
    const table = [HEAD, ...[9000, 9001, 9002].map((n) => row(`0100007F:${port(n)}`, 1000))];
    const server = new LocalServer({
      uid: 1000,
      key: () => privateKey,
      tables: () => [table.join("\n")],
      environmentIdAt: (address) => Promise.resolve(address.endsWith("9000") ? null : address),
    });
    const next = async () => new URL((await server.target())!.url).port;
    expect([await next(), await next(), await next()]).toEqual(["9001", "9002", "9001"]);
    server.attached();
    expect(await next()).toBe("9001");
  });

  it("is not looked for without a key", async () => {
    const server = new LocalServer({ uid: 1000, key: () => null, tables: () => [] });
    expect(await server.target()).toBeNull();
  });
});
