// @effect-diagnostics-next-line nodeBuiltinImport:off -- Ed25519 test keys.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import {
  newSystemHostNonce,
  readSystemHostPublicKey,
  signSystemHostProof,
  systemHostProofBytes,
  verifySystemHostProof,
} from "./systemHostProof.ts";

const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
const nonce = Buffer.alloc(32, 7).toString("base64url");
const environmentId = "environment-1";
const sig = signSystemHostProof({ privateKey, nonce, environmentId })!;

describe("system host proof (2018)", () => {
  it("signs exactly the label, the nonce bytes and the environment id, parted by zero bytes", () => {
    expect(systemHostProofBytes(nonce, environmentId)).toEqual(
      Buffer.concat([
        Buffer.from("persi-screen-host-v1\0"),
        Buffer.alloc(32, 7),
        Buffer.from("\0environment-1"),
      ]),
    );
  });

  it("holds for its own nonce, environment and key only", () => {
    const good = { publicKey, nonce, environmentId, sig };
    expect(verifySystemHostProof(good)).toBe(true);
    expect(verifySystemHostProof({ ...good, nonce: newSystemHostNonce() })).toBe(false);
    expect(verifySystemHostProof({ ...good, environmentId: "environment-2" })).toBe(false);
    const other = NodeCrypto.generateKeyPairSync("ed25519").publicKey;
    expect(verifySystemHostProof({ ...good, publicKey: other })).toBe(false);
  });

  it("refuses a signature or nonce written another way, and never throws", () => {
    const padded = `${sig}==`;
    const base64 = Buffer.from(sig, "base64url").toString("base64");
    for (const bad of [padded, base64, sig.slice(1), `${sig}A`, "", null, 1, "!".repeat(86)])
      expect(verifySystemHostProof({ publicKey, nonce, environmentId, sig: bad })).toBe(false);
    // The last character carries spare bits: the same bytes must have one spelling.
    for (const bad of [`${nonce.slice(0, 42)}d`, `${nonce}=`, "", "A".repeat(42)])
      expect(systemHostProofBytes(bad, environmentId)).toBeNull();
    for (const bad of ["", "a\0b", "x".repeat(257)])
      expect(systemHostProofBytes(nonce, bad)).toBeNull();
  });

  it("reads an Ed25519 public key and nothing else", () => {
    const pem = (key: NodeCrypto.KeyObject, type: "spki" | "pkcs8") =>
      key.export({ format: "pem", type }).toString();
    const key = readSystemHostPublicKey(pem(publicKey, "spki"));
    expect(
      key !== null && verifySystemHostProof({ publicKey: key, nonce, environmentId, sig }),
    ).toBe(true);
    expect(readSystemHostPublicKey(pem(privateKey, "pkcs8"))).toBeNull();
    const p256 = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey;
    expect(readSystemHostPublicKey(pem(p256, "spki"))).toBeNull();
    expect(readSystemHostPublicKey("-----BEGIN PUBLIC KEY-----\nnot a key")).toBeNull();
  });
});
