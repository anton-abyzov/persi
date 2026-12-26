# Legacy orchestration migration

Orchestration v2 snapshots `state.sqlite` into `statev2.sqlite` before opening writable persistence
on its first launch. Only the copy receives v2 migrations; the original remains available to v1.
Subsequent launches reuse the copy without refreshing it from v1. It creates v2 thread shell events first and imports
the complete user and assistant transcript lazily when a client reads or continues the thread. No
import command is needed, and large histories can appear in stages. The
v1 projection tables remain the import source and provide a read-only recovery source if an import
needs investigation.

V1 can stay open during the import and keeps using its own database. The copy is made once, so later
conversations and changes in either version do not reach the other. Settings, attachments and
workspace files stay shared.

The v2 desktop app uses a separate browser profile. Cookies and caches do not carry over, so websites
opened inside the app may need a new sign-in. On its first launch it copies stashed prompts, unsent
drafts, layout and theme from v1. Later changes stay in v2.

## Imported data

The shell import preserves the project and thread identifiers, title, provider and model selection,
runtime and interaction modes, branch, worktree path, creation and update times, archive and delete
times, settlement override and timestamps, snooze timestamps, pin timestamp and order, and linked
pull request. The metadata repair path fills snooze, pin order, `unsettledAt`, and linked pull request
fields for threads imported before those fields were covered.

Transcript import reads user and assistant rows from `projection_thread_messages`. It preserves
message identifiers, text, supported attachments, timestamps, role, and ordering. A message that was
still streaming becomes an interrupted turn item.

The importer does not translate provider session identity, native provider runs, checkpoints and
diffs, activities and tool calls, approvals, or proposed plans. V2 therefore must not present those
records as migrated history.

## First continuation

A migrated thread has no active provider thread. Its first continuation creates a fresh provider
session and sends a legacy handoff built only from user and assistant messages. It selects intact
messages with the same [budget](../user/portable-handoffs.md#context-limits) as a provider switch.
Text that does not fit stays in the thread, where the agent can retrieve it. A separate recovery
excerpt keeps the newest transcript suffix within 32,000 characters, including section labels and the
import notice. Neither replaces the full imported transcript.

Before continuing a long or important thread, read its recent messages and repeat in the next message
any older requirement the agent still needs. When the old conversation holds conflicting
instructions, start a new thread with a short handoff instead.

## Client and server cutover

Clients and servers must agree on `ORCHESTRATION_PROTOCOL_VERSION` (currently 2). The client
runtime appends `orchestrationProtocol=2` to the socket URL, and the `/ws` route rejects a missing
or mismatched version with HTTP 426 (`orchestration_protocol_incompatible`) before any RPC or auth
work runs. The client checks the environment descriptor the same way: a missing version means the
host predates protocol 2, and a different version means both sides need updating. Either direction
blocks the connection as `unsupported` with a message naming the machine to update rather than
running half-upgraded. See `packages/client-runtime/src/connection/compatibility.ts` and
`apps/server/src/ws.ts`.

## Divergent migration ids

`effect_sql_migrations` records `migration_id` and `name`, but the migrator compares ids only:
rows at or below the recorded maximum are skipped without checking names. A database that ran a
local or fork migration under an id this build later assigns to a different migration therefore
never receives this build's migration at that id. `runMigrations` logs each recorded id whose name
differs from the manifest so the skipped schema change is diagnosable. There is no safe id range
for a fork inside this ledger: any id at or below a future upstream id masks it forever, so fork
schema changes belong in a separate migration table or outside the migrator entirely.

## Recovery

There is no supported whole-thread export. Recovery uses an untouched copy of the environment's
`userdata` directory. Before a major server update, stop the server and copy that directory to a safe
place. The default is `~/.specwithcode/userdata`, or `~/.specweave-studio/userdata` on an older install
that was not moved. A server started with `--base-dir <path>` uses `<path>/userdata`. For a remote
environment, make and read the copy on the machine that runs it.

If a migrated transcript is missing from the app, keep the copy unchanged and open its database
read-only, without starting a server:

```sh
sqlite3 -readonly /path/to/recovery-copy/state.sqlite
```

At the SQLite prompt, list recent legacy threads:

```sql
.headers on
.mode tabs
SELECT thread_id, title, updated_at
FROM projection_threads
ORDER BY updated_at DESC;
```

Then print one transcript, replacing `<thread-id>` with a value from the first query:

```sql
SELECT role, text, created_at
FROM projection_thread_messages
WHERE thread_id = '<thread-id>'
  AND role IN ('user', 'assistant')
ORDER BY created_at, message_id;
```

Open only the copied database. Never edit it, and never start a server against the recovery copy,
because startup can run migrations and write new state.
