/**
 * How the screen service of a Linux machine proves itself to that machine's
 * server on the screen sharing host socket (2018).
 *
 * The service holds an Ed25519 private key only its own user can read; the
 * public half is a file only root can write. The server sends a fresh nonce,
 * the service signs it together with the server's environment id. So the
 * server holds nothing that could make a proof, an answer cannot be replayed,
 * and one given to another server is worth nothing here.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- a synchronous Ed25519 signature from a PEM key.
import * as NodeCrypto from "node:crypto";

const LABEL = "persi-screen-host-v1";
const NONCE_BYTES = 32;
const SIGNATURE_BYTES = 64;
const MAX_ENVIRONMENT_ID_BYTES = 256;

/** The bytes of a base64url text without padding, or null unless it is the one way to write `length` bytes. */
const exactBytes = (value: unknown, length: number): Buffer | null => {
  if (typeof value !== "string" || value.length !== Math.ceil((length * 4) / 3)) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === length && bytes.toString("base64url") === value ? bytes : null;
};

/** A fresh nonce for one challenge. The server forgets it once it was answered. */
export const newSystemHostNonce = (): string =>
  NodeCrypto.randomBytes(NONCE_BYTES).toString("base64url");

/**
 * Exactly what is signed: `persi-screen-host-v1`, a zero byte, the 32 nonce bytes, a zero byte,
 * the environment id as UTF-8. Null for a nonce or an environment id that is not well formed.
 */
export const systemHostProofBytes = (nonce: string, environmentId: string): Buffer | null => {
  const nonceBytes = exactBytes(nonce, NONCE_BYTES);
  const id = Buffer.from(environmentId, "utf8");
  if (
    nonceBytes === null ||
    id.length === 0 ||
    id.length > MAX_ENVIRONMENT_ID_BYTES ||
    id.includes(0)
  )
    return null;
  return Buffer.concat([Buffer.from(`${LABEL}\0`, "ascii"), nonceBytes, Buffer.from([0]), id]);
};

/** The public key in `/etc/persi/screen-host.pub`: Ed25519 in SPKI PEM, or null for anything else. */
export const readSystemHostPublicKey = (pem: string): NodeCrypto.KeyObject | null => {
  // `createPublicKey` also takes a private key; one lying in a readable file must not count.
  if (pem.length > 1024 || !pem.startsWith("-----BEGIN PUBLIC KEY-----")) return null;
  try {
    const key = NodeCrypto.createPublicKey({ key: pem, format: "pem", type: "spki" });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
};

/** The `sig` of a `system_proof`, or null when the nonce, the environment id or the key is not usable. */
export const signSystemHostProof = (input: {
  readonly privateKey: NodeCrypto.KeyObject;
  readonly nonce: string;
  readonly environmentId: string;
}): string | null => {
  const { privateKey } = input;
  const bytes = systemHostProofBytes(input.nonce, input.environmentId);
  if (bytes === null || privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519")
    return null;
  return NodeCrypto.sign(null, bytes, privateKey).toString("base64url");
};

/** Whether `sig` is the service's signature over this server's own nonce and environment id. */
export const verifySystemHostProof = (input: {
  readonly publicKey: NodeCrypto.KeyObject;
  readonly nonce: string;
  readonly environmentId: string;
  readonly sig: unknown;
}): boolean => {
  const { publicKey } = input;
  const bytes = systemHostProofBytes(input.nonce, input.environmentId);
  const signature = exactBytes(input.sig, SIGNATURE_BYTES);
  if (
    bytes === null ||
    signature === null ||
    publicKey.type !== "public" ||
    publicKey.asymmetricKeyType !== "ed25519"
  )
    return false;
  try {
    return NodeCrypto.verify(null, bytes, publicKey, signature);
  } catch {
    return false;
  }
};
