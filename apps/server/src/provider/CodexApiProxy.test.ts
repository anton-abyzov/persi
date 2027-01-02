// @effect-diagnostics nodeBuiltinImport:off -- Loopback socket tests for CodexApiProxy.
import * as NodeNet from "node:net";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";

import {
  extractEnvBaseUrlTargets,
  isCodexApiProxyTargetAllowed,
  isPrivateOrMetadataHost,
  startCodexApiProxy,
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

  it("blocks bracketed/expanded/IPv4-mapped IPv6 private hosts and rejects http: base URLs", () => {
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
      "100.64.0.1",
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
});
