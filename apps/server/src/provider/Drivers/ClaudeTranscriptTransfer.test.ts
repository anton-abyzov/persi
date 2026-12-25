import * as DateTime from "effect/DateTime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  claudeHomeFromContinuationKey,
  claudeHomesDiffer,
  findClaudeTranscript,
  relocateClaudeTranscript,
  transferClaudeTranscript,
} from "./ClaudeTranscriptTransfer.ts";
import { encodeClaudeProjectDir } from "../../usage/projectFolderSessions.ts";

const SLUG = "-Users-anton-repo";

const homes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "studio-claude-homes-" });
  const fromHome = path.join(root, "a");
  const toHome = path.join(root, "b");
  const project = path.join(fromHome, "projects", SLUG);
  yield* fs.makeDirectory(path.join(project, "sess-1", "sub"), { recursive: true });
  yield* fs.writeFileString(path.join(project, "sess-1.jsonl"), '{"type":"user"}\n');
  yield* fs.writeFileString(path.join(project, "sess-1", "sub", "agent.jsonl"), "{}\n");
  yield* fs.makeDirectory(path.join(toHome, "projects"), { recursive: true });
  return { fs, path, fromHome, toHome };
});

it("reads the home from a Claude continuation key only", () => {
  assert.equal(claudeHomeFromContinuationKey("claude:home:/Users/a/.claude"), "/Users/a/.claude");
  assert.equal(claudeHomeFromContinuationKey("claude:home:"), null);
  assert.equal(claudeHomeFromContinuationKey("codex:account:one"), null);
  // An open-model route's key names its endpoint before the home.
  const endpoint = encodeURIComponent("https://api.deepseek.com/anthropic");
  assert.equal(
    claudeHomeFromContinuationKey(`claude:endpoint:${endpoint}:claude:home:/Users/a/.claude`),
    "/Users/a/.claude",
  );
  assert.ok(claudeHomesDiffer("claude:home:/a", "claude:home:/b"));
  assert.ok(!claudeHomesDiffer("claude:home:/a", "claude:home:/a/"));
  assert.ok(!claudeHomesDiffer("claude:home:/a", "codex:instance:x"));
});

it.effect("copies the transcript and its subagent folder into the other home", () =>
  Effect.gen(function* () {
    const { fs, path, fromHome, toHome } = yield* homes;
    const result = yield* transferClaudeTranscript({ fromHome, toHome, sessionId: "sess-1" });
    const target = path.join(toHome, "projects", SLUG, "sess-1.jsonl");
    assert.deepEqual(result, { status: "copied", file: target });
    assert.equal(yield* fs.readFileString(target), '{"type":"user"}\n');
    assert.equal(
      yield* fs.readFileString(path.join(toHome, "projects", SLUG, "sess-1", "sub", "agent.jsonl")),
      "{}\n",
    );
    assert.ok(!(yield* fs.exists(`${target}.${process.pid}.partial`)));
    const found = yield* findClaudeTranscript({ home: toHome, sessionId: "sess-1" });
    assert.equal(found?.projectSlug, SLUG);
    // The target is now at least as new: a second move in the same direction writes nothing.
    const again = yield* transferClaudeTranscript({ fromHome, toHome, sessionId: "sess-1" });
    assert.equal(again.status, "current");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("moves the newer transcript back after the other home ran the session", () =>
  Effect.gen(function* () {
    const { fs, path, fromHome, toHome } = yield* homes;
    yield* transferClaudeTranscript({ fromHome, toHome, sessionId: "sess-1" });
    const inB = path.join(toHome, "projects", SLUG, "sess-1.jsonl");
    yield* fs.writeFileString(inB, '{"type":"user"}\n{"type":"assistant"}\n');
    const later = DateTime.toDateUtc(
      DateTime.makeUnsafe(DateTime.toEpochMillis(DateTime.nowUnsafe()) + 5_000),
    );
    yield* fs.utimes(inB, later, later);
    const back = yield* transferClaudeTranscript({
      fromHome: toHome,
      toHome: fromHome,
      sessionId: "sess-1",
    });
    assert.equal(back.status, "copied");
    assert.equal(
      yield* fs.readFileString(path.join(fromHome, "projects", SLUG, "sess-1.jsonl")),
      '{"type":"user"}\n{"type":"assistant"}\n',
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reports a missing transcript and refuses unsafe session ids", () =>
  Effect.gen(function* () {
    const { fromHome, toHome } = yield* homes;
    assert.deepEqual(yield* transferClaudeTranscript({ fromHome, toHome, sessionId: "sess-2" }), {
      status: "missing",
    });
    assert.equal(yield* findClaudeTranscript({ home: fromHome, sessionId: "../sess-1" }), null);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** One Claude home and two real folders its sessions ran in. */
const folders = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "studio-claude-folders-" }),
  );
  const home = path.join(root, "home");
  const projectFolder = path.join(root, "project-1");
  const appFolder = path.join(root, "app", "project-1");
  yield* fs.makeDirectory(projectFolder);
  yield* fs.makeDirectory(appFolder, { recursive: true });
  const transcriptIn = (folder: string, sessionId: string) =>
    path.join(home, "projects", encodeClaudeProjectDir(folder), `${sessionId}.jsonl`);
  const write = Effect.fnUntraced(function* (
    folder: string,
    sessionId: string,
    text: string,
    modified: string,
  ) {
    const file = transcriptIn(folder, sessionId);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, text);
    const at = DateTime.toDateUtc(DateTime.makeUnsafe(modified));
    yield* fs.utimes(file, at, at);
  });
  return { fs, path, root, home, projectFolder, appFolder, transcriptIn, write };
});

const EARLIER = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";

it.effect("finds the newest copy of a session, whichever folder holds it", () =>
  Effect.gen(function* () {
    const { home, projectFolder, appFolder, transcriptIn, write } = yield* folders;
    // Both ways round, so directory order cannot pass this by chance.
    yield* write(projectFolder, "sess-1", "one\n", EARLIER);
    yield* write(appFolder, "sess-1", "one\ntwo\n", LATER);
    yield* write(projectFolder, "sess-2", "one\ntwo\n", LATER);
    yield* write(appFolder, "sess-2", "one\n", EARLIER);
    // A copy that kept its source's time is older than the longer transcript.
    yield* write(projectFolder, "sess-3", "one\n", LATER);
    yield* write(appFolder, "sess-3", "one\ntwo\n", LATER);
    yield* write(projectFolder, "sess-4", "one\ntwo\n", LATER);
    yield* write(appFolder, "sess-4", "one\n", LATER);
    for (const [sessionId, folder] of [
      ["sess-1", appFolder],
      ["sess-2", projectFolder],
      ["sess-3", appFolder],
      ["sess-4", projectFolder],
    ] as const) {
      const found = yield* findClaudeTranscript({ home, sessionId });
      assert.equal(found?.file, transcriptIn(folder, sessionId));
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps the turns made in the other folder when a session moves back", () =>
  Effect.gen(function* () {
    const { fs, home, projectFolder, appFolder, transcriptIn, write } = yield* folders;
    // The stale copy sits in the folder the session returns to, in both directions.
    yield* write(projectFolder, "sess-1", "one\n", EARLIER);
    yield* write(appFolder, "sess-1", "one\ntwo\n", LATER);
    yield* write(appFolder, "sess-2", "one\n", EARLIER);
    yield* write(projectFolder, "sess-2", "one\ntwo\n", LATER);
    for (const [sessionId, toCwd] of [
      ["sess-1", projectFolder],
      ["sess-2", appFolder],
    ] as const) {
      const file = transcriptIn(toCwd, sessionId);
      assert.deepEqual(yield* relocateClaudeTranscript({ home, sessionId, toCwd }), {
        status: "copied",
        file,
      });
      assert.equal(yield* fs.readFileString(file), "one\ntwo\n");
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("leaves the newest copy alone and keeps the old one after a move", () =>
  Effect.gen(function* () {
    const { fs, home, projectFolder, appFolder, transcriptIn, write } = yield* folders;
    yield* write(projectFolder, "sess-1", "one\n", EARLIER);
    const move = { home, sessionId: "sess-1", toCwd: appFolder };
    assert.equal((yield* relocateClaudeTranscript(move)).status, "copied");
    assert.equal(yield* fs.readFileString(transcriptIn(projectFolder, "sess-1")), "one\n");
    yield* write(appFolder, "sess-1", "one\ntwo\n", LATER);
    assert.equal((yield* relocateClaudeTranscript(move)).status, "current");
    assert.equal(yield* fs.readFileString(transcriptIn(appFolder, "sess-1")), "one\ntwo\n");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("names the directory after the real folder when the project is a link", () =>
  Effect.gen(function* () {
    const { fs, path, root, home, projectFolder, appFolder, transcriptIn, write } = yield* folders;
    const link = path.join(root, "linked");
    yield* fs.symlink(projectFolder, link);
    yield* write(appFolder, "sess-1", "one\n", EARLIER);
    const result = yield* relocateClaudeTranscript({ home, sessionId: "sess-1", toCwd: link });
    assert.deepEqual(result, { status: "copied", file: transcriptIn(projectFolder, "sess-1") });
    assert.ok(!(yield* fs.exists(transcriptIn(link, "sess-1"))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
