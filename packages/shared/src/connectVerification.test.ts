import { describe, expect, it } from "vite-plus/test";
import { base64url, CompactSign, generateKeyPair } from "jose";
import { hasVerification, verifyConnectPolicy } from "./connectVerification.ts";

const sub = "user_test";
const grant = { destination: "machine-A", key: "x".repeat(43), purpose: "device" };
const fixture = async (recoverySigner = false, exp = 120) => {
  const enroll = async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const key = base64url.encode(new Uint8Array(await crypto.subtle.exportKey("raw", publicKey)));
    const sign = (typ: string, body: object) =>
      new CompactSign(new TextEncoder().encode(JSON.stringify(body)))
        .setProtectedHeader({ alg: "ES256", typ })
        .sign(privateKey);
    return { sign, key, proof: await sign("persi-enrollment+jws", { sub, key }) };
  };
  const primary = await enroll();
  const recovery = await enroll();
  const authorization = await (recoverySigner ? recovery : primary).sign(
    "persi-connect-approval+jws",
    {
      sub,
      primary: primary.key,
      recovery: recovery.key,
      iat: 60,
      exp,
      grants: [grant],
    },
  );
  return { userId: sub, primary, recovery, authorization };
};

describe("independent verification", () => {
  it.each([false, true])(
    "checks the intended device, destination, purpose and expiry (recovery %s)",
    async (backup) => {
      const policy = await verifyConnectPolicy(JSON.stringify(await fixture(backup)));
      expect(hasVerification(policy, 60, "device", grant.key, grant.destination)).toBe(true);
      expect(hasVerification(policy, 59, "device", grant.key)).toBe(false);
      expect(hasVerification(policy, 120, "device", grant.key)).toBe(false);
      expect(hasVerification(policy, 60, "device", grant.key, "machine-B")).toBe(false);
      expect(hasVerification(policy, 60, "device", "y".repeat(43))).toBe(false);
      expect(hasVerification(policy, 60, "worker", grant.key)).toBe(false);
    },
  );
  it("requires two tested pins and a bounded signature over that exact account and key set", async () => {
    const a = await fixture();
    const b = await fixture();
    for (const input of [
      { ...a, userId: "user_other" },
      { ...a, recovery: a.primary },
      { ...a, recovery: b.recovery },
      { ...a, recovery: { ...a.recovery, proof: b.recovery.proof } },
      { ...a, authorization: b.authorization },
      await fixture(false, 86461),
    ]) {
      await expect(verifyConnectPolicy(JSON.stringify(input))).rejects.toThrow(
        "Independent Connect verification is invalid.",
      );
    }
  });
});
