/**
 * 2101: the devices whose screen access was taken back from a distance and whose host has not
 * confirmed it yet. The relay opens nothing for a device while it is in here, so a take-back holds
 * from the moment it is asked, with the app closed and across a restart of the server.
 *
 * Kept in a small file of this server. It can only refuse: no entry lets anyone in.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off - one small file, written before the answer goes out; the relay that reads it is a plain class.
import * as NodeFS from "node:fs";

import {
  SCREEN_SHARE_TAKE_BACKS_MAX,
  SCREEN_SHARE_THUMBPRINT_PATTERN,
  type ScreenShareTakenBackBy,
} from "@specweave-studio/contracts";

export const SCREEN_SHARE_TAKE_BACKS_FILE = "screen-share-take-backs.json";

export interface ScreenShareTakeBack {
  readonly thumbprint: string;
  /** The device's own name, to show while it waits. */
  readonly label: string;
  readonly shortId: string;
  readonly by: ScreenShareTakenBackBy;
}

export interface ScreenShareTakeBacksIo {
  /** Null when there is no file. Throws when it cannot be read. */
  readonly read: () => string | null;
  readonly write: (text: string) => void;
}

const named = (value: unknown): ScreenShareTakenBackBy | null => {
  if (typeof value !== "object" || value === null) return null;
  const { label, shortId } = value as Record<string, unknown>;
  return typeof label === "string" && typeof shortId === "string" ? { label, shortId } : null;
};

const entryOf = (value: unknown): ScreenShareTakeBack | null => {
  const device = named(value);
  if (device === null) return null;
  const { thumbprint, by } = value as Record<string, unknown>;
  const taker = named(by);
  return typeof thumbprint === "string" &&
    SCREEN_SHARE_THUMBPRINT_PATTERN.test(thumbprint) &&
    taker !== null
    ? { thumbprint, ...device, by: taker }
    : null;
};

export class ScreenShareTakeBacks {
  private readonly entries = new Map<string, ScreenShareTakeBack>();
  private readonly io: ScreenShareTakeBacksIo;
  /** The last change did not reach the file. */
  private unsaved = false;
  private readable: boolean;

  constructor(io: ScreenShareTakeBacksIo) {
    this.io = io;
    this.readable = this.load();
  }

  /** False when the file was there and did not read: whom it refused is not known any more. */
  get healthy(): boolean {
    return this.readable;
  }

  /** A person at the machine turned sharing off, so whom to let in is theirs to decide again. */
  startAfresh(): void {
    if (this.readable) return;
    this.readable = true;
    // Not saved: the damaged file is still there, and says so again until this works.
    if (!this.save()) this.readable = false;
  }

  private load(): boolean {
    try {
      const text = this.io.read();
      if (text === null) return true;
      const file = JSON.parse(text) as { readonly v?: unknown; readonly devices?: unknown } | null;
      if (file?.v !== 1 || !Array.isArray(file.devices)) return false;
      const entries = file.devices.map(entryOf);
      for (const entry of entries) if (entry !== null) this.entries.set(entry.thumbprint, entry);
      return entries.every((entry) => entry !== null);
    } catch {
      return false;
    }
  }

  has(thumbprint: string): boolean {
    return this.entries.has(thumbprint);
  }

  list(): ReadonlyArray<ScreenShareTakeBack> {
    return [...this.entries.values()];
  }

  /** Refuses the device from now on, also when false: then the file does not say so yet. */
  add(entry: ScreenShareTakeBack): boolean {
    if (!this.has(entry.thumbprint) && this.entries.size >= SCREEN_SHARE_TAKE_BACKS_MAX)
      return false;
    this.entries.set(entry.thumbprint, entry);
    return this.save();
  }

  /** The host deleted the grants. A person there may allow the device again. */
  clear(thumbprint: string): boolean {
    return !this.entries.delete(thumbprint) || this.save();
  }

  /** Writes a change that did not reach the file, so a restart does not bring an old one back. */
  flush(): void {
    if (this.unsaved) this.save();
  }

  private save(): boolean {
    this.unsaved = true;
    // A damaged file is not written over: it would then read as a whole list after a restart.
    if (!this.readable) return false;
    try {
      this.io.write(JSON.stringify({ v: 1, devices: this.list() }));
      this.unsaved = false;
    } catch {
      // Tried again by `flush`.
    }
    return !this.unsaved;
  }
}

/** The file's reads and writes: whole or not at all, and readable by this user only. */
export const takeBacksFile = (path: string): ScreenShareTakeBacksIo => ({
  read: () => {
    try {
      return NodeFS.readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
  write: (text) => {
    const temporary = `${path}.${process.pid}.tmp`;
    const file = NodeFS.openSync(temporary, "w", 0o600);
    try {
      NodeFS.writeSync(file, text);
      NodeFS.fsyncSync(file);
    } finally {
      NodeFS.closeSync(file);
    }
    NodeFS.renameSync(temporary, path);
  },
});
