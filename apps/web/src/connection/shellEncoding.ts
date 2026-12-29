import { StoredOrchestrationShellSnapshot as StoredShellSnapshot } from "@specweave-studio/client-runtime/platform";
import { OrchestrationV2ThreadShellJson } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fingerprintChunks } from "./cacheWriteGuard";

const StoredShellSnapshotJson = Schema.fromJsonString(StoredShellSnapshot);
export const decodeStoredShellSnapshot = Schema.decodeUnknownEffect(StoredShellSnapshotJson);
const encodeSmallShell = Schema.encodeEffect(StoredShellSnapshotJson);
const encodeShellEnvelope = Schema.encodeEffect(StoredShellSnapshot);
const encodeThreads = Schema.encodeEffect(Schema.Array(OrchestrationV2ThreadShellJson));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const SHELL_BATCH_SIZE = 128;

// Move the next slice to a new browser task. A resolved promise or a fiber
// yield alone can drain in the same turn, keeping input and paint waiting.
const nextCacheTask = Effect.callback<void>((resume) => {
  const channel = new MessageChannel();
  const close = () => {
    channel.port1.close();
    channel.port2.close();
  };
  channel.port1.addEventListener(
    "message",
    () => {
      close();
      resume(Effect.void);
    },
    { once: true },
  );
  channel.port1.start();
  channel.port2.postMessage(null);
  return Effect.sync(close);
});

type Thread = typeof OrchestrationV2ThreadShellJson.Type;
type EncodedThread = typeof OrchestrationV2ThreadShellJson.Encoded;

/**
 * The shell reducer replaces changed rows and shares unchanged rows by reference.
 * Key by the immutable row, not its thread id: updates can keep the same id and
 * timestamp. A discarded row and its encoding can be collected together.
 */
export function makeShellEncoder() {
  const encodedRows = new WeakMap<Thread, EncodedThread>();
  const encodeThreadBatches = (threads: readonly Thread[]) =>
    Effect.gen(function* () {
      const rows: EncodedThread[] = [];
      for (let offset = 0; offset < threads.length; offset += SHELL_BATCH_SIZE) {
        const batch = threads.slice(offset, offset + SHELL_BATCH_SIZE);
        const changed = batch.filter((thread) => !encodedRows.has(thread));
        if (changed.length > 0) {
          const encoded = yield* encodeThreads(changed);
          for (const [index, thread] of changed.entries()) {
            encodedRows.set(thread, encoded[index]!);
          }
        }
        for (const thread of batch) rows.push(encodedRows.get(thread)!);
        yield* nextCacheTask;
      }
      return rows;
    });

  // Encode the envelope afresh and keep the same field order as the small path.
  return (stored: typeof StoredShellSnapshot.Type) =>
    Effect.gen(function* () {
      const { threads, archivedThreads } = stored.snapshot;
      if (threads.length + archivedThreads.length <= SHELL_BATCH_SIZE) {
        return yield* encodeSmallShell(stored);
      }
      const encoded = yield* encodeShellEnvelope({
        ...stored,
        snapshot: { ...stored.snapshot, threads: [], archivedThreads: [] },
      });
      return yield* encodeJson({
        ...encoded,
        snapshot: {
          ...encoded.snapshot,
          threads: yield* encodeThreadBatches(threads),
          archivedThreads: yield* encodeThreadBatches(archivedThreads),
        },
      });
    });
}

export const shellFingerprint = (text: string) =>
  Effect.gen(function* () {
    const chunks = fingerprintChunks(text);
    let result = chunks.next();
    while (!result.done) {
      yield* nextCacheTask;
      result = chunks.next();
    }
    return result.value;
  });
