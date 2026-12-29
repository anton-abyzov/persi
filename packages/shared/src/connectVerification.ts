/**
 * A separate user-presence check for a bounded set of Connect keys. Only the
 * operator supplies these pins. Nothing from a request can choose a verifier,
 * change the protected account or turn verification off. Ordinary device,
 * session, grant, scope and DPoP checks still apply.
 */
import * as Schema from "effect/Schema";
import { base64url, compactVerify, type CryptoKey } from "jose";

const Id = Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_.:-]{1,160}$/u)));
const Key = Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u)));
const Enrollment = Schema.Struct({ key: Schema.String, proof: Schema.String });
const decodePolicy = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      userId: Schema.String.pipe(Schema.check(Schema.isPattern(/^user_[A-Za-z0-9]+$/u))),
      primary: Enrollment,
      recovery: Enrollment,
      authorization: Schema.String,
    }),
  ),
);
const decodeEnrollment = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      sub: Id,
      key: Schema.String,
    }),
  ),
);
const Grant = Schema.Struct({
  destination: Id,
  purpose: Schema.Literals(["device", "worker", "management", "link", "admin"]),
  key: Key,
});
export type VerificationGrant = typeof Grant.Type;
const decodeAuthorization = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      sub: Id,
      primary: Schema.String,
      recovery: Schema.String,
      iat: Schema.Int,
      exp: Schema.Int,
      grants: Schema.Array(Grant),
    }),
  ),
);

const MAX_VERIFICATION_SECONDS = 24 * 60 * 60;
export interface ConnectVerification {
  readonly userId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly grants: ReadonlyArray<VerificationGrant>;
}

const readSigned = async (token: string, publicKey: CryptoKey, expected: string) => {
  const { payload, protectedHeader } = await compactVerify(token, publicKey, {
    algorithms: ["ES256"],
  });
  if (protectedHeader.typ !== expected || protectedHeader.b64 === false)
    throw new Error("Wrong Connect verification purpose.");
  return new TextDecoder("utf-8", { fatal: true }).decode(payload);
};

async function verifyEnrollment(userId: string, enrollment: typeof Enrollment.Type) {
  const raw = base64url.decode(enrollment.key);
  if (raw.length !== 65 || raw[0] !== 4 || base64url.encode(raw) !== enrollment.key)
    throw new Error("Invalid Connect verifier.");
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    new Uint8Array(raw),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const result = decodeEnrollment(await readSigned(enrollment.proof, key, "persi-enrollment+jws"));
  if (result.sub !== userId || result.key !== enrollment.key)
    throw new Error("Wrong Connect enrollment.");
  return key;
}

/** Verify once per configuration change. Always recheck the time at use. */
export async function verifyConnectPolicy(text: string): Promise<ConnectVerification> {
  try {
    if (text.length > 32_768) throw new Error();
    const { userId, primary, recovery, authorization } = decodePolicy(text);
    if (primary.key === recovery.key) throw new Error();
    const main = await verifyEnrollment(userId, primary);
    const backup = await verifyEnrollment(userId, recovery);
    const typ = "persi-connect-approval+jws";
    const approval = decodeAuthorization(
      await readSigned(authorization, main, typ).catch(() =>
        readSigned(authorization, backup, typ),
      ),
    );
    if (
      approval.sub !== userId ||
      approval.primary !== primary.key ||
      approval.recovery !== recovery.key ||
      approval.iat < 0 ||
      approval.exp <= approval.iat ||
      approval.exp - approval.iat > MAX_VERIFICATION_SECONDS ||
      approval.grants.length > 128
    )
      throw new Error();
    return { userId, issuedAt: approval.iat, expiresAt: approval.exp, grants: approval.grants };
  } catch {
    // A schema error can include the input. Never print the policy.
    throw new Error("Independent Connect verification is invalid.");
  }
}

/** A token exchange precedes the destination choice. Check it again on connect. */
export function hasVerification(
  policy: ConnectVerification,
  nowSeconds: number,
  purpose: VerificationGrant["purpose"],
  key: string | null | undefined,
  destination?: string,
): boolean {
  return (
    nowSeconds >= policy.issuedAt &&
    nowSeconds < policy.expiresAt &&
    policy.grants.some(
      (grant) =>
        grant.purpose === purpose &&
        grant.key === key &&
        (destination === undefined || grant.destination === destination),
    )
  );
}

/** A machine proves the exact public key in its signed link request. */
export async function linkKeyId(publicKey: string): Promise<string> {
  const bytes = new TextEncoder().encode(publicKey.trim().replace(/\r\n/gu, "\n"));
  return base64url.encode(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes)));
}
