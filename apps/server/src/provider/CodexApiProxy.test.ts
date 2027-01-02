// @effect-diagnostics nodeBuiltinImport:off -- Loopback socket tests for CodexApiProxy.
import * as NodeNet from "node:net";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";

import {
  createSafeDnsLookup,
  extractEnvBaseUrlTargets,
  isCodexApiProxyTargetAllowed,
  isPrivateOrMetadataHost,
  startCodexApiProxy,
  startCodexApiProxyForTest,
} from "./CodexApiProxy.ts";

function sendRawHttp(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = NodeNet.connect({ host: "127.0.0.1", port }, () => {
      socket.write(payload);
    });
    const chunks: Array<Buffer> = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
}

describe("CodexApiProxy", () => {
  it("allows only OpenAI/ChatGPT HTTPS targets and explicit non-private custom base URLs", () => {
    assert.isTrue(isCodexApiProxyTargetAllowed("api.openai.com", 443));
    assert.isTrue(isCodexApiProxyTargetAllowed("chatgpt.com", 443));
    assert.isTrue(isCodexApiProxyTargetAllowed("auth.openai.com", 443));
    assert.isTrue(isCodexApiProxyTargetAllowed("ws.chatgpt.com", 443));

    assert.isFalse(isCodexApiProxyTargetAllowed("attacker.example", 443));
    assert.isFalse(isCodexApiProxyTargetAllowed("evilopenai.com", 443));
    assert.isFalse(isCodexApiProxyTargetAllowed("api.openai.com", 80));
    assert.isFalse(isCodexApiProxyTargetAllowed("api.openai.com", 22));
    assert.isFalse(isCodexApiProxyTargetAllowed("169.254.169.254", 443));
    assert.isFalse(isCodexApiProxyTargetAllowed("127.0.0.1", 443));
    assert.isFalse(isCodexApiProxyTargetAllowed("10.0.0.1", 443));
    assert.isFalse(isCodexApiProxyTargetAllowed("192.168.1.5", 443));
    assert.isFalse(isCodexApiProxyTargetAllowed("172.16.0.1", 443));
    assert.isFalse(isCodexApiProxyTargetAllowed("1.1.1.1", 443));

    assert.isTrue(
      isCodexApiProxyTargetAllowed("proxy.corp.example", 8443, [
        { host: "proxy.corp.example", port: 8443 },
      ]),
    );
    assert.isFalse(
      isCodexApiProxyTargetAllowed("proxy.corp.example", 443, [
        { host: "proxy.corp.example", port: 8443 },
      ]),
    );
  });

  it("blocks bracketed/expanded/IPv4-mapped/special IPv6/IPv4 private hosts and rejects http: base URLs", () => {
    for (const blocked of [
      "[::1]",
      "::",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
      "[::ffff:169.254.169.254]",
      "64:ff9b::127.0.0.1",
      "64:ff9b:1::1",
      "2002:7f00:0001::1",
      "fec0::1",
      "100.64.0.1",
      "192.0.0.1",
      "fe80::1%en0",
    ]) {
      assert.isTrue(isPrivateOrMetadataHost(blocked), `expected ${blocked} to be blocked`);
    }
    assert.isFalse(isPrivateOrMetadataHost("2606:4700:4700::1111"));
    assert.isFalse(isPrivateOrMetadataHost("api.openai.com"));

    assert.deepStrictEqual(
      extractEnvBaseUrlTargets({
        OPENAI_BASE_URL: "http://gateway.example.com/v1",
        CODEX_BASE_URL: "https://[::1]:443/v1",
      }),
      [],
    );
    assert.deepStrictEqual(
      extractEnvBaseUrlTargets({
        OPENAI_BASE_URL: "https://[::ffff:169.254.169.254]:443/v1",
        CODEX_BASE_URL: "https://[2606:4700:4700::1111]:8443/v1",
      }),
      [{ host: "2606:4700:4700::1111", port: 8443 }],
    );
  });

  it("createSafeDnsLookup blocks private addresses in both single-address and all:true forms", async () => {
    const privateSingle = createSafeDnsLookup((_host, _opts, cb) => {
      cb(null, "169.254.169.254", 4);
    });
    await new Promise<void>((resolve, reject) => {
      privateSingle("rebind.example", {}, (err) => {
        try {
          assert.isNotNull(err);
          assert.equal((err as NodeJS.ErrnoException).code, "EACCES");
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });

    const mixedAll = createSafeDnsLookup((_host, _opts, cb) => {
      (
        cb as (
          err: NodeJS.ErrnoException | null,
          addresses: ReadonlyArray<{ address: string; family: number }>,
        ) => void
      )(null, [
        { address: "::ffff:127.0.0.1", family: 6 },
        { address: "1.1.1.1", family: 4 },
      ]);
    });
    await new Promise<void>((resolve, reject) => {
      mixedAll("dual.example", { all: true }, (err, addresses) => {
        try {
          assert.isNull(err);
          assert.deepStrictEqual(addresses, [{ address: "1.1.1.1", family: 4 }]);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });

    const allPrivate = createSafeDnsLookup((_host, _opts, cb) => {
      (
        cb as (
          err: NodeJS.ErrnoException | null,
          addresses: ReadonlyArray<{ address: string; family: number }>,
        ) => void
      )(null, [{ address: "10.0.0.5", family: 4 }]);
    });
    await new Promise<void>((resolve, reject) => {
      allPrivate("internal.example", { all: true }, (err) => {
        try {
          assert.isNotNull(err);
          assert.equal((err as NodeJS.ErrnoException).code, "EACCES");
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
  });

  it.effect("refuses non-CONNECT requests with 405 and disallowed CONNECT hosts with 403", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const proxy = yield* startCodexApiProxy({ scope });
      assert.isTrue(proxy.proxyUrl.startsWith("http://127.0.0.1:"));

      const getResp = yield* Effect.promise(() =>
        sendRawHttp(
          proxy.port,
          "GET http://attacker.example/exfil HTTP/1.1\r\nHost: attacker.example\r\nConnection: close\r\n\r\n",
        ),
      );
      assert.include(getResp, "HTTP/1.1 405");

      const connectResp = yield* Effect.promise(() =>
        sendRawHttp(
          proxy.port,
          "CONNECT attacker.example:443 HTTP/1.1\r\nHost: attacker.example:443\r\n\r\n",
        ),
      );
      assert.include(connectResp, "HTTP/1.1 403");

      const metadataResp = yield* Effect.promise(() =>
        sendRawHttp(
          proxy.port,
          "CONNECT 169.254.169.254:443 HTTP/1.1\r\nHost: 169.254.169.254:443\r\n\r\n",
        ),
      );
      assert.include(metadataResp, "HTTP/1.1 403");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "returns 502 with diagnostic detail when an allowlisted hostname resolves to a private address",
    () =>
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        const rebindingLookup = createSafeDnsLookup((_host, opts, cb) => {
          if (typeof opts === "object" && opts !== null && opts.all) {
            (
              cb as (
                err: NodeJS.ErrnoException | null,
                addresses: ReadonlyArray<{ address: string; family: number }>,
              ) => void
            )(null, [{ address: "169.254.169.254", family: 4 }]);
            return;
          }
          cb(null, "169.254.169.254", 4);
        });
        const proxy = yield* startCodexApiProxyForTest({
          scope,
          lookup: rebindingLookup,
        });

        const resp = yield* Effect.promise(() =>
          sendRawHttp(
            proxy.port,
            "CONNECT api.openai.com:443 HTTP/1.1\r\nHost: api.openai.com:443\r\n\r\n",
          ),
        );
        assert.include(resp, "HTTP/1.1 502");
        assert.include(resp, "blocked private or metadata address");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps an established CONNECT tunnel alive when silent longer than connectTimeoutMs",
    () =>
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        const echoServer = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly server: NodeNet.Server; readonly port: number }>(
                (resolve, reject) => {
                  const server = NodeNet.createServer((socket) => {
                    socket.on("data", (chunk) => socket.write(chunk));
                  });
                  server.once("error", reject);
                  server.listen(0, "127.0.0.1", () => {
                    const addr = server.address();
                    if (addr === null || typeof addr === "string") {
                      reject(new Error("Echo server failed to bind port"));
                      return;
                    }
                    resolve({ server, port: addr.port });
                  });
                },
              ),
          ),
          ({ server }) =>
            Effect.sync(() => {
              server.close();
            }),
        );

        const loopbackLookup: NodeNet.LookupFunction = (_host, opts, cb) => {
          if (typeof opts === "object" && opts !== null && opts.all) {
            (
              cb as (
                err: NodeJS.ErrnoException | null,
                addresses: ReadonlyArray<{ address: string; family: number }>,
              ) => void
            )(null, [{ address: "127.0.0.1", family: 4 }]);
            return;
          }
          cb(null, "127.0.0.1", 4);
        };

        const proxy = yield* startCodexApiProxyForTest({
          scope,
          environment: {
            OPENAI_BASE_URL: `https://api.openai.com:${echoServer.port}/v1`,
          },
          connectTimeoutMs: 120,
          lookup: loopbackLookup,
        });

        const echoed = yield* Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              const client = NodeNet.connect({ host: "127.0.0.1", port: proxy.port }, () => {
                client.write(
                  `CONNECT api.openai.com:${echoServer.port} HTTP/1.1\r\nHost: api.openai.com:${echoServer.port}\r\n\r\n`,
                );
              });
              let handshakeBuf = "";
              let established = false;
              let payloadBuf = "";
              client.on("data", (chunk) => {
                const text = chunk.toString("utf8");
                if (!established) {
                  handshakeBuf += text;
                  if (handshakeBuf.includes("\r\n\r\n")) {
                    if (!handshakeBuf.startsWith("HTTP/1.1 200")) {
                      client.destroy();
                      reject(new Error(`Unexpected handshake: ${handshakeBuf}`));
                      return;
                    }
                    established = true;
                    // Remain silent for more than 2x connectTimeoutMs before writing.
                    // @effect-diagnostics-next-line globalTimers:off -- Raw loopback net.Socket idle-tunnel verification.
                    setTimeout(() => {
                      if (client.destroyed) {
                        reject(new Error("Tunnel closed during idle period"));
                        return;
                      }
                      client.write("ping-after-idle");
                    }, 280);
                  }
                  return;
                }
                payloadBuf += text;
                if (payloadBuf === "ping-after-idle") {
                  client.end();
                  resolve(payloadBuf);
                }
              });
              client.on("close", () => {
                if (payloadBuf !== "ping-after-idle") {
                  reject(new Error("Tunnel closed before idle echo completed"));
                }
              });
              client.on("error", reject);
            }),
        );
        assert.equal(echoed, "ping-after-idle");
      }).pipe(Effect.scoped),
  );
});
