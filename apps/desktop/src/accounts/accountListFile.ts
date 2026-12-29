// @effect-diagnostics nodeBuiltinImport:off -- A small file the hub reads before its windows and writes from plain callbacks.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  initialAccountEntries,
  parseAccountEntries,
  type AccountEntries,
} from "./accountEntries.ts";

/**
 * Reads the account list. A file that cannot be read as one is kept beside it and the app
 * opens on the main account; the homes stay on disk either way.
 */
export async function loadAccountEntries(
  path: string,
  onProblem: (message: string) => void,
): Promise<AccountEntries> {
  let json: string;
  try {
    json = await NodeFSP.readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") onProblem(String(error));
    return initialAccountEntries;
  }
  const entries = parseAccountEntries(json);
  if (entries !== null) return entries;
  onProblem("the account list is not readable; it was set aside");
  await NodeFSP.rename(path, `${path}.unreadable`).catch((error: unknown) =>
    onProblem(String(error)),
  );
  return initialAccountEntries;
}

export async function saveAccountEntries(path: string, entries: AccountEntries): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await NodeFSP.writeFile(temporary, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
  await NodeFSP.rename(temporary, path);
}
