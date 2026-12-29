// @effect-diagnostics-next-line nodeBuiltinImport:off -- a pure synchronous hash used to name a file.
import * as NodeCrypto from "node:crypto";

import { isValidSecretName } from "../auth/ServerSecretStore.ts";

/**
 * The secret-store name of a replay marker. Proof fields are relay-signed text
 * of any shape, so the name carries their SHA-256, never the text itself: a
 * `jti` such as `../x` cannot name a file outside the secrets folder.
 */
export const replayMarkerName = (prefix: string, proofValue: string): string =>
  `${prefix}${NodeCrypto.createHash("sha256").update(proofValue, "utf8").digest("hex")}`;

/**
 * True for the file of a mint or health marker that `replayMarkerName` named. Such a file
 * holds only the time the proof was used, never a secret. The match is exact, so a real
 * secret whose name merely starts like a marker's is not taken for one.
 */
export const isHashedReplayMarkerFile = (fileName: string): boolean =>
  /^cloud-(?:mint|health)-(?:jti|nonce)-[0-9a-f]{64}\.bin$/u.test(fileName);

/**
 * The name an earlier build gave the same marker: the proof text itself. A
 * proof that build already accepted is still within its lifetime after an
 * upgrade, so its old marker is read too. A text that never made a valid name
 * was never stored under one.
 */
export const legacyReplayMarkerName = (prefix: string, proofValue: string): string | undefined =>
  isValidSecretName(`${prefix}${proofValue}`) ? `${prefix}${proofValue}` : undefined;
