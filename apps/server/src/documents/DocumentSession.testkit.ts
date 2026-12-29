// @effect-diagnostics nodeBuiltinImport:off - The fixture sheet is written and read back with node:fs.
/** A project with one sheet, and windows on it, for the live session tests. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect } from "@effect/vitest";
import {
  type DocumentSessionAccess,
  type DocumentSessionEvent,
  ProjectId,
} from "@specweave-studio/contracts";
import {
  type SheetDocument,
  serializeSheetDocument,
  setCells,
  validateSheetDocument,
} from "@specweave-studio/shared/officeSheet";
import {
  applySheetUpdate,
  createSheetYDoc,
  onSheetUpdate,
  readSheetYDoc,
  sheetUpdateFromBase64,
  sheetUpdateToBase64,
  writeSheetChange,
} from "@specweave-studio/shared/sheetCollab";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as DocumentSession from "./DocumentSession.ts";
import { parseSheetSidecar, sheetSidecarPath } from "./sheetYDoc.ts";

const layerFiles = WorkspaceFileSystem.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
);

// A private home and a scratch folder per test: nothing here touches a live store.
export const layerTest = DocumentSession.layer.pipe(
  Layer.provideMerge(layerFiles),
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provide(
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "studio-document-session-test-" }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

export function sheet(input: unknown): SheetDocument {
  const checked = validateSheetDocument(input);
  if (!checked.ok) throw new Error(checked.error);
  return checked.document;
}

export const BUDGET = sheet({
  title: "Budget",
  tabs: [
    {
      name: "Plan",
      cells: { A1: "Item", B1: "Cost", A2: "Rent", B2: 1200, A3: "Total", B3: "=SUM(B2:B2)" },
      formats: { "B2:B3": { kind: "currency", currency: "USD" } },
    },
  ],
});
export const TEXT = serializeSheetDocument(BUDGET);
export const RELATIVE = ".specweave/artifacts/budget.sheet.json";
export const PROJECT = ProjectId.make("project-1480");

/** A project folder holding one saved sheet. */
export const project = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "studio-document-session-" });
  NodeFS.mkdirSync(NodePath.join(cwd, ".specweave", "artifacts"), { recursive: true });
  const file = NodePath.join(cwd, RELATIVE);
  NodeFS.writeFileSync(file, TEXT);
  return {
    cwd,
    file,
    target: { cwd, relativePath: RELATIVE },
    read: () => NodeFS.readFileSync(file, "utf8"),
    cells: () => sheet(JSON.parse(NodeFS.readFileSync(file, "utf8"))).tabs[0]!.cells,
  };
});

type Snapshot = Extract<DocumentSessionEvent, { type: "snapshot" }>;

/** One window on the sheet: its own merge document, fed by the session's events. */
export const openWindow = (
  target: { readonly cwd: string; readonly relativePath: string },
  sessionKey: string,
  access: DocumentSessionAccess = "edit",
) =>
  Effect.gen(function* () {
    const sessions = yield* DocumentSession.DocumentSession;
    const events = yield* Queue.unbounded<DocumentSessionEvent>();
    const fiber = yield* sessions.open({ ...target, sessionKey, access }).pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
    const first = (yield* Queue.take(events)) as Snapshot;
    expect(first.type).toBe("snapshot");
    const doc = createSheetYDoc();
    applySheetUpdate(doc, sheetUpdateFromBase64(first.update)!, "remote");
    /** The next event, merged when it is a change. */
    const next = Queue.take(events).pipe(
      Effect.tap((event) =>
        Effect.sync(() => {
          if (event.type === "update") {
            applySheetUpdate(doc, sheetUpdateFromBase64(event.update)!, "remote");
          }
        }),
      ),
    );
    /** The next event of one kind, merging the changes on the way. */
    const nextOf = <T extends DocumentSessionEvent["type"]>(type: T) =>
      Effect.gen(function* () {
        for (;;) {
          const event = yield* next;
          if (event.type === type) return event as Extract<DocumentSessionEvent, { type: T }>;
        }
      });
    /** An edit made in this window, as the update it would send. */
    const edit = (change: (document: SheetDocument) => SheetDocument): string => {
      const updates: Uint8Array[] = [];
      const stop = onSheetUpdate(doc, (update) => updates.push(update));
      const before = readSheetYDoc(doc);
      writeSheetChange(doc, before, change(before.document), "local");
      stop();
      expect(updates).toHaveLength(1);
      return sheetUpdateToBase64(updates[0]!);
    };
    const send = (change: (document: SheetDocument) => SheetDocument) =>
      sessions.update({ ...target, sessionKey, update: edit(change) });
    return {
      first,
      doc,
      fiber,
      events,
      next,
      nextOf,
      edit,
      send,
      cells: () => readSheetYDoc(doc).document.tabs[0]!.cells,
    };
  });

/** What the sidecar beside `file` holds: its updates, and the revision its last line marks as saved. */
export const logOf = (file: string) => {
  const text = NodeFS.readFileSync(sheetSidecarPath(file), "utf8");
  const entries = parseSheetSidecar(text)?.entries ?? [];
  const last = entries.at(-1);
  return {
    text,
    updates: entries.filter((entry) => "update" in entry).length,
    marked: last !== undefined && "saved" in last ? last.saved : null,
  };
};

export const at = (name: string) => {
  const match = /^([A-Z])(\d+)$/.exec(name)!;
  return { col: match[1]!.charCodeAt(0) - 65, row: Number(match[2]) - 1 };
};
export const put = (name: string, value: string | number) => (document: SheetDocument) =>
  setCells(document, 0, [[at(name), value]]);
