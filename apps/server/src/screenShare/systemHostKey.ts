/**
 * The public key of this Linux machine's screen service (2018), as the server
 * may trust it: a file only root can write. The service holds the private half,
 * so nothing read here can make a proof.
 *
 * The file is opened once and every check is made on that handle, never on the
 * path again: not a link, a regular file, owned by root, writable by no one
 * else, small, and an Ed25519 public key. Anything else reads as no key.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off - O_NOFOLLOW and the owner of an open handle; Effect FileSystem exposes neither.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - as above.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off - the type of a parsed key.
import type * as NodeCrypto from "node:crypto";

import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { readSystemHostPublicKey } from "@specweave-studio/shared/systemHostProof";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

const MAX_KEY_FILE_BYTES = 1024;
/** Write permission for the group or for everyone. */
const OTHERS_MAY_WRITE = 0o022;

export interface SystemHostKey {
  /** The file's text: a file that changed in any way is another key. */
  readonly pem: string;
  readonly publicKey: NodeCrypto.KeyObject;
}

/** Where the key is and who must own it. Only a test provides another one: no setting reaches this. */
export const SystemHostKeyFile = Context.Reference<{
  readonly path: string;
  readonly ownerUid: number;
}>("specweave-studio/screenShare/SystemHostKeyFile", {
  defaultValue: () => ({ path: "/etc/persi/screen-host.pub", ownerUid: 0 }),
});

const readKeyFile = async (path: string, ownerUid: number): Promise<SystemHostKey | null> => {
  let file: NodeFSP.FileHandle | undefined;
  try {
    // O_NONBLOCK: a pipe at that path must not hold the open.
    file = await NodeFSP.open(
      path,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.uid !== ownerUid ||
      (info.mode & OTHERS_MAY_WRITE) !== 0 ||
      info.size === 0 ||
      info.size > MAX_KEY_FILE_BYTES
    )
      return null;
    const { buffer, bytesRead } = await file.read(Buffer.alloc(info.size), 0, info.size, 0);
    const pem = buffer.toString("latin1", 0, bytesRead);
    const publicKey = readSystemHostPublicKey(pem);
    return publicKey === null ? null : { pem, publicKey };
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => undefined);
  }
};

/** Reads the key as it is now, or null. On anything but Linux the file is never looked at. */
export const makeSystemHostKeyReader: Effect.Effect<Effect.Effect<SystemHostKey | null>> =
  Effect.gen(function* () {
    if ((yield* HostProcessPlatform) !== "linux") return Effect.succeed(null);
    const { path, ownerUid } = yield* SystemHostKeyFile;
    return Effect.promise(() => readKeyFile(path, ownerUid));
  });
