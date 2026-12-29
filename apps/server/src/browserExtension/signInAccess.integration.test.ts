/**
 * Who reaches the sign-in view (1488 AC-07), over the real login and WebSocket code: every kind of
 * session this server can mint, each calling the four sign-in methods.
 */
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { SIGN_IN_VIEW_REFUSAL } from "../auth/RpcAuthorization.ts";
import { derivedSessions } from "../orchestration-v2/CardAnswerProvenance.sessions.testkit.ts";

// Scopes do not help, and neither does counting as a person on other cards. A shell can mint a
// one-time code, so a window paired with one is not proof of a person.
const PERSON = ["own-app", "connect-device"];
const RAN = ["ran", "ran", "ran", "ran"];
const REFUSED = RAN.map(() => SIGN_IN_VIEW_REFUSAL);

describe("who reaches the sign-in view (1488 AC-07)", () => {
  beforeAll(() => derivedSessions(), 120_000);

  it("only the own app and an approved device with its own key", async () => {
    const { signInView } = await derivedSessions();
    expect(Object.keys(signInView)).toEqual(
      expect.arrayContaining([...PERSON, "management-key", "local-cli-credential"]),
    );
    expect(signInView).toEqual(
      Object.fromEntries(
        Object.keys(signInView).map((name) => [name, PERSON.includes(name) ? RAN : REFUSED]),
      ),
    );
  });

  it("not a device removed while its socket is still open", async () => {
    expect((await derivedSessions()).signInViewRemoved).toEqual(REFUSED);
  });
});
