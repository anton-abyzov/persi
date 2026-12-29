// @effect-diagnostics nodeBuiltinImport:off - The fixture sheet is written and read back with node:fs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import {
  type SheetDocument,
  serializeSheetDocument,
  setCells,
} from "@specweave-studio/shared/officeSheet";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as DocumentSession from "./DocumentSession.ts";
import {
  BUDGET,
  PROJECT,
  at,
  layerTest,
  openWindow,
  project,
  put,
  sheet,
} from "./DocumentSession.testkit.ts";

/** Close to the sheet: the same tab, one cell apart. */
const SIMILAR = setCells(BUDGET, 0, [[at("B2"), 77]]);
const UNLIKE = sheet({
  title: "Other",
  tabs: [{ name: "Plan", cells: { A1: "Name", B1: "Age" } }],
});
it.layer(layerTest, { excludeTestServices: true })("a file put in an open sheet's place", (it) => {
  /** Windows does not tell what became of a replaced file. */
  const itTells = NodePath.sep === "\\" ? it.effect.skip : it.effect;
  /** Put `document` under the sheet's name, as one step; `away` keeps the old file elsewhere. */
  const replace = (file: string, document: SheetDocument, away: boolean) => {
    const text = serializeSheetDocument(document);
    NodeFS.writeFileSync(`${file}.tmp`, text);
    if (away) NodeFS.renameSync(file, NodePath.join(NodePath.dirname(file), "..", "moved.json"));
    NodeFS.renameSync(`${file}.tmp`, file);
    return text;
  };

  describe("another sheet, with nothing unsaved", () => {
    itTells("never gets an edit still being typed, however the window joins again", () =>
      Effect.gen(function* () {
        const { target, file, read } = yield* project;
        const sessions = yield* DocumentSession.DocumentSession;
        const window = yield* openWindow(target, "window-aaaa");
        const typed = window.edit(put("A1", "For the first sheet"));
        const text = replace(file, SIMILAR, true);
        yield* sessions.reconcile(target);
        const { reason } = yield* window.nextOf("closed");
        expect(reason).toContain("replaced by another file");
        const refused = yield* sessions
          .update({ ...target, sessionKey: "window-aaaa", update: typed })
          .pipe(Effect.flip);
        expect(refused.code).toBe("not_open");
        // The refusal can reach the window before the reason does. It then joins by itself, under
        // its key or a new one that names the old, and would make the edit again on what it gets.
        for (const again of [
          { sessionKey: "window-aaaa" },
          { sessionKey: "window-bbbb", continues: "window-aaaa" },
        ]) {
          const events = yield* sessions
            .open({ ...target, access: "edit", ...again })
            .pipe(Stream.runCollect);
          expect([...events]).toEqual([{ type: "closed", reason }]);
        }
        yield* sessions.settleAll;
        expect(read()).toBe(text);
        // A person opening it again gets the file that is here now.
        const opened = yield* openWindow(target, "window-cccc");
        expect(opened.cells().B2).toBe(77);
      }),
    );

    itTells("is not written by an agent that read the old one", () =>
      Effect.gen(function* () {
        const { target, file, read } = yield* project;
        const sessions = yield* DocumentSession.DocumentSession;
        yield* openWindow(target, "window-aaaa");
        const write = sessions.writeSheet({
          projectId: PROJECT,
          workspaceRoot: target.cwd,
          name: "budget",
          merge: true,
          sheet: { title: "Budget", tabs: [{ name: "Plan", cells: { A5: "Agent" } }] },
          by: { id: "thread-1" },
        });
        const text = replace(file, SIMILAR, true);
        const refused = yield* write.pipe(Effect.flip);
        expect(refused.detail).toContain("Conflict: sheet budget was replaced by another file");
        expect(read()).toBe(text);
        // Told once: a write after that is for the sheet that is here now.
        expect(Option.isNone(yield* write)).toBe(true);
      }),
    );
  });

  it.effect("holds a window to why its session ended for that sheet only", () =>
    Effect.gen(function* () {
      const { target, file } = yield* project;
      const sessions = yield* DocumentSession.DocumentSession;
      const window = yield* openWindow(target, "window-aaaa");
      NodeFS.rmSync(file);
      yield* sessions.reconcile(target);
      yield* window.nextOf("closed");
      // The same window, shown another sheet since: its key counts for the first one only.
      const relativePath = target.relativePath.replace("budget", "other");
      NodeFS.writeFileSync(NodePath.join(target.cwd, relativePath), serializeSheetDocument(UNLIKE));
      const other = yield* openWindow({ ...target, relativePath }, "window-aaaa");
      expect(other.cells()).toMatchObject({ A1: "Name" });
    }),
  );

  itTells("is this sheet, saved by a tool that replaces files, whatever it changed", () =>
    Effect.gen(function* () {
      const { target, file, cells } = yield* project;
      const sessions = yield* DocumentSession.DocumentSession;
      const window = yield* openWindow(target, "window-aaaa");
      const empty = sheet({ title: "Budget", tabs: [{ name: "Plan", cells: {} }] });
      for (const next of [SIMILAR, UNLIKE, empty, BUDGET]) {
        replace(file, next, false);
        yield* sessions.reconcile(target);
        yield* window.nextOf("update");
        expect(window.cells()).toEqual(next.tabs[0]!.cells);
      }
      yield* window.send(put("A4", "Mine"));
      yield* sessions.settleAll;
      expect(cells()).toMatchObject({ B2: 1200, A4: "Mine" });
    }),
  );
});
