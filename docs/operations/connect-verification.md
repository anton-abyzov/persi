# Independent owner approval for Persi Connect

This is an operator-managed opt-in for one account. Deploying the code alone leaves verification off. Coordinate a maintenance window before opting in. Every approved key needs a fresh signed grant within 24 hours. This version requires distributing the new policy to the relay and each destination on every renewal.

## What the approval proves

A [Google sign-in](https://developers.google.com/identity/openid-connect) supplies an identity. [DPoP](https://www.rfc-editor.org/rfc/rfc9449.html) binds an access token to a client key. Persi still checks its local device approval, worker grant and access limits. [Clerk reverification](https://clerk.com/docs/guides/secure/reverification) can fall back to the first factor when a second factor is missing. This policy requires separate evidence.

The owner authorizes specific keys, purposes and destinations using an independent [Secure Enclave](https://developer.apple.com/documentation/cryptokit/secureenclave) signature. The Mac requires [user presence](https://developer.apple.com/documentation/security/secaccesscontrolcreateflags/userpresence) for each signature. A signed grant lasts 1 to 24 hours. A second prompt is not required on every request during that window. Do not approve a browser profile or key on an untrusted device.

Only an administrator outside the Connect account may install or replace the trusted signers. The signers and their proofs are part of the administrator-installed policy. The verifier checks their signatures and distinct keys. It cannot establish hardware provenance, physical separation or administrator identity from a public key. Verify those during supervised setup. Never accept an enrollment, replacement or import solely on the basis of email, a Google login or a Connect session.

## Preflight

1. On every destination, keep a direct local desktop or local CLI session open. Verify an independent OS administrator route, including on headless hosts. Check clock synchronization. Record the running build, actual service state directory and availability of each worker. Stop if any critical route has no replacement.
2. On each destination, read `persi connect status --json` for the same installation as the service. Compare `environmentId`, `cloudUserId` and `linkKeyId` with the intended machine and account. Missing identifiers stop setup. A saved CLI sign-in can differ from the running desktop.
3. On each destination, inventory **public proof fingerprints only** using the supported command below. Treat them as candidates. Match each to the originating device in person. Never export tokens, private keys, cookies, proofs or the database.

   ```sh
   persi db query "SELECT DISTINCT subject, proof_key_thumbprint FROM auth_sessions WHERE revoked_at IS NULL AND julianday(expires_at) > julianday('now') AND proof_key_thumbprint IS NOT NULL"
   ```

4. On the controller, inventory devices and worker grants separately. An older client that cannot report its full public fingerprint stays unapproved. An updated managed client can report its own fingerprint when the relay requires verification. A short display ID is insufficient.
5. On the controller, check for unbound remote worker credentials, unbound file links, phone links without proof and clients that only send bearer credentials for administrative changes. They will be refused. Postpone activation until every required route has a proof-capable replacement. Drain open transfers before switching policy.

## Enroll and prove recovery

On each of two independently controlled Macs, build the reviewed helper with Swift 6. Use private, non-synced directories and absolute paths for the variables below. The wrapped local key stays on its original Mac. The enrollment record is public metadata. Use an approved paired transfer for that record and compare both keys in person.

```sh
swiftc -swift-version 6 "$REPO/scripts/connect/verify-owner.swift" -o "$HELPER"
"$HELPER" enroll "$OWNER_SUBJECT" "$LOCAL_WRAPPED_KEY" "$LOCAL_PUBLIC_ENROLLMENT"
```

On the primary Mac, prepare a JSON array of grants. Each object has a `purpose`, a `destination` and a `key`. Each key is a full base64url SHA-256 fingerprint without the `jkt:` prefix. Use the smallest set needed. A purpose never implies any other purpose.

| Purpose      | Destination    | Key                                                  |
| ------------ | -------------- | ---------------------------------------------------- |
| `device`     | Environment ID | Browser or phone DPoP thumbprint                     |
| `worker`     | Environment ID | Agent grant DPoP thumbprint                          |
| `management` | Environment ID | Fleet management DPoP thumbprint                     |
| `link`       | Environment ID | Machine's `linkKeyId` for linking or tunnel recovery |
| `admin`      | `relay`        | Approved administrative DPoP thumbprint              |

On each signer Mac, run this command against the same pair of public enrollment records. Use a new output path on each run. Read the complete list before confirming. Supply Touch ID or a password only to the OS prompt.

```sh
"$HELPER" approve "$OWNER_SUBJECT" "$LOCAL_WRAPPED_KEY" "$PRIMARY_ENROLLMENT" "$RECOVERY_ENROLLMENT" "$GRANTS" 1 "$NEW_POLICY"
```

On an isolated canary, exercise **both** signed policies. Prove an authorized sign-in, denied unapproved key, blocked expired policy, successful recovery signature, retained direct local access and a working replacement worker. Stop if either signer or the local path fails. Never use the public fleet as a negative test fixture.

## Activation and renewal

1. On the canary and then each destination, install the validated policy using the OS administrator. Use the exact `verificationDirectory` from status. The directory itself enables protection. Stage the complete directory and publish it atomically. For later updates atomically replace `policy.json` inside it. On Unix the parent, directory and file must be root-owned, readable by the service and unwritable by ordinary users. On Windows restrict write, replacement and deletion to administrators and SYSTEM throughout the ProgramData path. Independently verify the ACL. A missing or invalid policy inside the directory blocks remote access.
2. On the deployment controller, use the production environment's protected configuration. Set `RELAY_VERIFICATION_OWNER` to the confirmed Clerk subject and `RELAY_VERIFICATION_POLICY` to the signed policy via the secret manager. Deploy the reviewed main branch using the existing relay workflow. A partial or malformed configuration must fail deployment. Both values absent means no protected account. Keep deployment controls independent of the Connect login.
3. On the controller, check authenticated `GET /v1/environments` for the relay state and `studio_machine_list` with `fresh: true` for each destination's own state. A missing field means unknown. `off` means no machine policy. `blocked` means remote credentials cannot be used. `active` reports a current policy, without proving any specific session works. Only report enforcement after confirming both layers, exact approvals, ordinary device consent and a trusted end-to-end connection. Unreachable machines stay unverified.
4. On each destination, verify screen, terminal, file and worker access through the intended path. The next authenticated request rechecks approval. Existing watched sockets recheck within 30 seconds when first enabled and every 5 seconds while protected. Already running operating-system jobs are not terminated. Review those separately.
5. On a signer Mac, repeat approval before expiry. Replace each installed policy and redeploy the relay. Removing a key from the policy stops its next use. Revoke any lost device or worker through the existing revocation controls too. Never restore an older signed policy that reauthorizes a removed key.

If a signer is lost, use the tested recovery Mac and local administrator access to provision a replacement. If both are lost, keep remote access blocked and repeat supervised setup through independent local administrator and deployment controls. Never disable the policy to recover through email.

## Reading relay status and unlinking

The relay reports `active` when an unexpired policy grants a device access to at least one linked environment. Check each destination separately. Connection and status requests both require a current grant for the selected machine.

On an enrolled account, `specweave-studio connect unlink` disables local access. Its bearer token cannot revoke a protected relay link. Use a client with an independently approved `admin` grant for `relay` and a DPoP proof bound to the request and access token to revoke the link. Signing in again or repeating the CLI command cannot supply that proof.
