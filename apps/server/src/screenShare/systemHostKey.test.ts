// @effect-diagnostics nodeBuiltinImport:off - real files, links and modes in a private folder.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, describe, expect, it } from "@effect/vitest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeSystemHostKeyReader, SystemHostKeyFile } from "./systemHostKey.ts";

const ME = process.getuid?.() ?? 0;
const folders: Array<string> = [];

const newKeyFile = () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-host-key-"));
  folders.push(folder);
  const path = NodePath.join(folder, "screen-host.pub");
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  NodeFS.writeFileSync(path, pem, { mode: 0o644 });
  return { folder, path, pem, privateKey };
};

/** Reads `path` as a Linux server would, where `ownerUid` stands for root. */
const read = (path: string, ownerUid = ME, platform: NodeJS.Platform = "linux") =>
  Effect.flatten(makeSystemHostKeyReader).pipe(
    Effect.provideService(HostProcessPlatform, platform),
    Effect.provideService(SystemHostKeyFile, { path, ownerUid }),
  );

afterEach(() => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

describe.skipIf(process.getuid === undefined)("the screen service's public key file", () => {
  it.effect("reads as a key only while root alone could have written it", () =>
    Effect.gen(function* () {
      const { folder, path, pem, privateKey } = newKeyFile();
      expect((yield* read(path))?.pem).toBe(pem);
      // Owned by the user the server runs as, not by root.
      expect(yield* read(path, ME + 1)).toBeNull();
      for (const mode of [0o664, 0o646]) {
        NodeFS.chmodSync(path, mode);
        expect(yield* read(path)).toBeNull();
      }
      NodeFS.chmodSync(path, 0o644);

      // A link to a good key, a folder, and nothing at all.
      const link = NodePath.join(folder, "link.pub");
      NodeFS.symlinkSync(path, link);
      expect(yield* read(link)).toBeNull();
      expect(yield* read(folder)).toBeNull();
      expect(yield* read(NodePath.join(folder, "missing.pub"))).toBeNull();

      // Too long, empty, and a private key.
      NodeFS.writeFileSync(path, pem + "\n".repeat(2_000));
      expect(yield* read(path)).toBeNull();
      NodeFS.writeFileSync(path, "");
      expect(yield* read(path)).toBeNull();
      NodeFS.writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }));
      expect(yield* read(path)).toBeNull();
    }),
  );

  it.effect("is never looked at on macOS or Windows", () =>
    Effect.gen(function* () {
      const { path } = newKeyFile();
      expect(yield* read(path, ME, "darwin")).toBeNull();
      expect(yield* read(path, ME, "win32")).toBeNull();
    }),
  );

  it.effect("turns the machine's capability on and off with it, without a restart", () =>
    Effect.gen(function* () {
      const { path, pem } = newKeyFile();
      NodeFS.rmSync(path);
      // Built into the test's scope: the descriptor reads the file again from there.
      const environmentOn = (platform: NodeJS.Platform) =>
        Layer.build(
          ServerEnvironment.layer.pipe(
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "persi-host-capability-" }),
            ),
          ),
        ).pipe(
          Effect.map((context) => Context.get(context, ServerEnvironment.ServerEnvironment)),
          Effect.provideService(HostProcessPlatform, platform),
          Effect.provideService(SystemHostKeyFile, { path, ownerUid: ME }),
        );
      const environment = yield* environmentOn("linux");
      const offered = Effect.map(environment.getDescriptor, (it) => it.capabilities.screenShare);
      const later = TestClock.adjust(
        `${ServerEnvironment.AGENT_ACTIVITY_PUBLISHING_CACHE_TTL_MS} millis`,
      );
      expect(yield* offered).toBe(false);
      NodeFS.writeFileSync(path, pem, { mode: 0o644 });
      yield* later;
      expect(yield* offered).toBe(true);
      NodeFS.rmSync(path);
      yield* later;
      expect(yield* offered).toBe(false);

      const mac = yield* environmentOn("darwin");
      expect((yield* mac.getDescriptor).capabilities.screenShare).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
