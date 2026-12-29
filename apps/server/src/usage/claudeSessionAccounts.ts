/**
 * Which account each Claude session ran on by its owner line, for the usage summary (2005),
 * as Usage > Machines settles it: the owners that report learned
 * (`usage-claude-session-owners.json`), then what the owner's other machines saw signed in.
 * Only reads those files; the machine report writes them.
 *
 * @module usage/claudeSessionAccounts
 */
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import {
  CLAUDE_SESSION_OWNERS_FILE,
  SESSION_HEAD_BYTES,
  decodeSessionOwnersFile,
  parseSessionOwner,
} from "./claudeSessionOwners.ts";
import {
  CLAUDE_SHARED_OWNERS_FILE,
  decodeSharedOwnersFile,
  resolveOwnerAccount,
} from "./claudeSharedOwners.ts";

/** Session id to the account key its owner is, for the session files given. */
export function makeClaudeSessionAccounts(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
) {
  // Owner lines this process read from session files the machine report has not seen yet.
  const headOwners = new Map<string, string | null>();
  const readHead = (file: string) =>
    fs.open(file, { flag: "r" }).pipe(
      Effect.flatMap((handle) => handle.readAlloc(SESSION_HEAD_BYTES)),
      Effect.map((bytes) => (Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : "")),
      Effect.scoped,
      // A removed transcript keeps its saved records and names no owner.
      Effect.orElseSucceed(() => null),
    );
  const readState = (name: string) =>
    fs.readFileString(path.join(stateDir, name)).pipe(Effect.orElseSucceed(() => ""));

  return (files: readonly { readonly path: string }[]) =>
    Effect.gen(function* () {
      const owners = decodeSessionOwnersFile(yield* readState(CLAUDE_SESSION_OWNERS_FILE));
      const shared = decodeSharedOwnersFile(yield* readState(CLAUDE_SHARED_OWNERS_FILE));
      const accounts = new Map<string, string>();
      // Nothing names an owner yet: no file head is worth reading.
      if (owners.owners.size === 0 && shared.size === 0)
        return accounts as ReadonlyMap<string, string>;
      for (const file of files) {
        if (!file.path.endsWith(".jsonl")) continue;
        // A file with no owner line is null there; only a file never read is missing.
        let owner = owners.files.has(file.path)
          ? owners.files.get(file.path)
          : headOwners.get(file.path);
        if (owner === undefined) {
          const head = yield* readHead(file.path);
          const parsed = head === null ? null : parseSessionOwner(head);
          // A head too short to say is read again next time.
          if (parsed === undefined) continue;
          owner = parsed === null ? null : parsed.owner;
          headOwners.set(file.path, owner);
        }
        const account = resolveOwnerAccount(owners, shared, owner);
        if (account !== null) accounts.set(path.basename(file.path, ".jsonl"), account);
      }
      return accounts as ReadonlyMap<string, string>;
    });
}
