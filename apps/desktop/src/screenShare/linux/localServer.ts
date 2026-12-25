// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off -- Loopback requests of a plain class, outside any Effect.
/**
 * Where this machine's own Persi server listens (2018). The kernel says which
 * loopback ports the enrolled user's programs listen on, and each is asked
 * for its environment id. No file is read for it: one that the desktop user
 * can write could name any address.
 *
 * The user's own programs can still listen there and pretend to be the
 * server. What they get is a link that shows nobody the screen: the signature
 * is over this server's nonce and id, no permission is ever taken from the
 * server, and what a viewer sees and sends is sealed between it and this
 * service. So the worst is a link that is missing, and the next port is tried.
 */
import * as NodeFS from "node:fs";
import type * as NodeCrypto from "node:crypto";

import { SCREEN_SHARE_HOST_PATH } from "@specweave-studio/contracts";
import { STUDIO_DEFAULT_PORT } from "@specweave-studio/shared/studioIdentity";
import { signSystemHostProof } from "@specweave-studio/shared/systemHostProof";

import type { ScreenShareHostTarget } from "../ScreenShareHost.ts";
import { isText, readJsonFields } from "./linkFields.ts";

/** Ports of one user that are asked, so one that opens thousands costs little. */
const MAX_PORTS = 32;
const ASK_MS = 2_000;
const MAX_DESCRIPTOR_BYTES = 64 * 1024;
const LISTENING = "0A";
/** `/proc/net/tcp` and `tcp6` write each 32-bit word of an address in the machine's own order. */
const LOOPBACK_HOSTS: Readonly<Record<string, string>> = {
  "0100007F": "127.0.0.1",
  "00000000": "127.0.0.1",
  "00000000000000000000000000000000": "127.0.0.1",
  "0000000000000000FFFF00000100007F": "127.0.0.1",
  "00000000000000000000000001000000": "[::1]",
};

/** `host:port` of every loopback listener of `uid`, the usual port first. */
export const loopbackListeners = (tables: ReadonlyArray<string>, uid: number): Array<string> => {
  const found = new Map<number, string>();
  for (const table of tables)
    for (const row of table.split("\n").slice(1)) {
      const [, local = "", , state, , , , owner] = row.trim().split(/\s+/);
      const [address = "", hex = ""] = local.split(":");
      const host = LOOPBACK_HOSTS[address];
      const port = Number.parseInt(hex, 16);
      if (state !== LISTENING || owner !== String(uid) || host === undefined || !(port > 0))
        continue;
      if (!found.has(port)) found.set(port, `${host}:${port}`);
    }
  const rank = (port: number) => (port === STUDIO_DEFAULT_PORT ? 0 : port);
  return [...found]
    .toSorted(([a], [b]) => rank(a) - rank(b))
    .slice(0, MAX_PORTS)
    .map(([, address]) => address);
};

const readTables = (): Array<string> =>
  ["/proc/net/tcp", "/proc/net/tcp6"].flatMap((file) => {
    try {
      return [NodeFS.readFileSync(file, "latin1")];
    } catch {
      // Without IPv6 there is no second table.
      return [];
    }
  });

/** The id of the Persi server at `address`, or null for anything else. */
const environmentIdAt = async (address: string): Promise<string | null> => {
  try {
    const response = await fetch(`http://${address}/.well-known/studio/environment`, {
      redirect: "error",
      signal: AbortSignal.timeout(ASK_MS),
    });
    if (!response.ok || response.body === null) return null;
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_DESCRIPTOR_BYTES) return null;
      chunks.push(chunk);
    }
    const id = readJsonFields(Buffer.concat(chunks))?.environmentId;
    return isText(id, 256) ? id : null;
  } catch {
    return null;
  }
};

export class LocalServer {
  private readonly deps: {
    readonly uid: number;
    readonly key: () => NodeCrypto.KeyObject | null;
    readonly tables?: () => ReadonlyArray<string>;
    readonly environmentIdAt?: (address: string) => Promise<string | null>;
  };
  /** Given out last, and not yet known to have taken this service as its host. */
  private trying: string | null = null;
  /** Gave no link since the last one that did: the others go first. */
  private readonly failed = new Set<string>();

  constructor(deps: LocalServer["deps"]) {
    this.deps = deps;
  }

  /** The server last given out accepted this service. */
  attached(): void {
    this.trying = null;
    this.failed.clear();
  }

  /** Where to connect next, or null when no server answers or this service has no key. */
  async target(): Promise<ScreenShareHostTarget | null> {
    if (this.trying !== null) this.failed.add(this.trying);
    this.trying = null;
    const privateKey = this.deps.key();
    if (privateKey === null) return null;
    const all = loopbackListeners((this.deps.tables ?? readTables)(), this.deps.uid);
    const ordered = [
      ...all.filter((address) => !this.failed.has(address)),
      ...all.filter((address) => this.failed.has(address)),
    ];
    const ids = await Promise.all(ordered.map(this.deps.environmentIdAt ?? environmentIdAt));
    const at = ids.findIndex((id) => id !== null);
    if (at < 0) return null;
    const address = ordered[at]!;
    const environmentId = ids[at]!;
    // Every server there is had its turn: start over with the usual one.
    if (this.failed.has(address)) this.failed.clear();
    this.trying = address;
    return {
      url: `ws://${address}${SCREEN_SHARE_HOST_PATH}`,
      sign: (nonce) => signSystemHostProof({ privateKey, nonce, environmentId }),
    };
  }
}
