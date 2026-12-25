// @effect-diagnostics nodeBuiltinImport:off -- a few files of the service's own, read and written outside any Effect.
/**
 * What the screen service keeps in its own folder (2018), which only its own
 * user can open: the sealed store with the key it is sealed under, and the
 * failed Unlocks. The rules of a store that does not open are a Mac's.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  ScreenShareKeptAttempts,
  ScreenShareSessionDeps,
} from "../screenShareSession.deps.ts";
import {
  sealScreenShareStore,
  unsealScreenShareStore,
  type ScreenShareKeyWrap,
} from "../screenShareSeal.ts";
import type { ScreenShareStoreIo } from "../ScreenShareStore.ts";
import { asFields, isWhole, readJsonFields } from "./linkFields.ts";

export const SCREEN_HOST_STATE_DIR = "/var/lib/persi-screen";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

const readOrNull = (file: string): Buffer | null => {
  try {
    return NodeFS.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

/** On disk before it takes the name: a crash or a power cut leaves the old file or the new one. */
const writeWhole = (file: string, bytes: Uint8Array): void => {
  const temporary = `${file}.${process.pid}.tmp`;
  NodeFS.rmSync(temporary, { force: true });
  const fd = NodeFS.openSync(temporary, "wx", 0o600);
  try {
    NodeFS.writeFileSync(fd, bytes);
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  NodeFS.renameSync(temporary, file);
  // The new name too, or a power cut could bring back an old count of failed Unlocks.
  const folder = NodeFS.openSync(NodePath.dirname(file), "r");
  try {
    NodeFS.fsyncSync(folder);
  } finally {
    NodeFS.closeSync(folder);
  }
};

/** The random key beside the store. It is made once; one of a wrong length is never replaced. */
const keyFileWrap = (file: string): ScreenShareKeyWrap => {
  let kept: Buffer | null = null;
  const key = (): Buffer => {
    if (kept !== null) return kept;
    let bytes = readOrNull(file);
    if (bytes === null) {
      bytes = NodeCrypto.randomBytes(KEY_BYTES);
      writeWhole(file, bytes);
    }
    if (bytes.length !== KEY_BYTES) throw new Error("the store's key does not read");
    kept = bytes;
    return bytes;
  };
  return {
    available: () => {
      try {
        return key().length === KEY_BYTES;
      } catch {
        return false;
      }
    },
    wrap: (text) => {
      const nonce = NodeCrypto.randomBytes(NONCE_BYTES);
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key(), nonce);
      return Buffer.concat([
        nonce,
        cipher.update(text, "utf8"),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
    },
    unwrap: (bytes) => {
      if (bytes.length < NONCE_BYTES + TAG_BYTES) throw new Error("cut short");
      const decipher = NodeCrypto.createDecipheriv(
        "aes-256-gcm",
        key(),
        bytes.subarray(0, NONCE_BYTES),
      );
      decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
      return Buffer.concat([
        decipher.update(bytes.subarray(NONCE_BYTES, bytes.length - TAG_BYTES)),
        decipher.final(),
      ]).toString("utf8");
    },
  };
};

export const storeFiles = (dir: string, now: () => number): ScreenShareStoreIo => {
  const file = NodePath.join(dir, "store.bin");
  const wrap = keyFileWrap(NodePath.join(dir, "store.key"));
  return {
    read: () => readOrNull(file),
    backupUnreadable: (timestamp) =>
      NodeFS.copyFileSync(file, `${file}.unreadable-${timestamp}`, NodeFS.constants.COPYFILE_EXCL),
    write: (bytes) => writeWhole(file, bytes),
    canSeal: wrap.available,
    seal: (text) => sealScreenShareStore(wrap, text),
    unseal: (bytes) => unsealScreenShareStore(wrap, bytes),
    now,
  };
};

const readAttempts = (bytes: Uint8Array): Record<string, ScreenShareKeptAttempts> | null => {
  const file = readJsonFields(bytes);
  const devices = asFields(file?.devices);
  if (file?.v !== 1 || devices === null) return null;
  const all: Record<string, ScreenShareKeptAttempts> = {};
  for (const [thumbprint, value] of Object.entries(devices)) {
    const entry = asFields(value);
    if (
      !isWhole(entry?.failures, 0, Number.MAX_SAFE_INTEGER) ||
      !isWhole(entry.pausedUntil, 0, Number.MAX_SAFE_INTEGER)
    )
      return null;
    all[thumbprint] = { failures: entry.failures, pausedUntil: entry.pausedUntil };
  }
  return all;
};

export const attemptsFile = (dir: string): NonNullable<ScreenShareSessionDeps["attempts"]> => {
  const file = NodePath.join(dir, "attempts.json");
  return {
    load: () => {
      try {
        const bytes = readOrNull(file);
        return bytes === null ? {} : readAttempts(bytes);
      } catch {
        return null;
      }
    },
    save: (all) => {
      try {
        writeWhole(file, Buffer.from(JSON.stringify({ v: 1, devices: all }), "utf8"));
        return true;
      } catch {
        return false;
      }
    },
  };
};

/** The service's own signing key, read for each link so that a new one is used at once. */
export const readHostKey = (dir: string): NodeCrypto.KeyObject | null => {
  try {
    const key = NodeCrypto.createPrivateKey(
      NodeFS.readFileSync(NodePath.join(dir, "host-key.pem")),
    );
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
};
