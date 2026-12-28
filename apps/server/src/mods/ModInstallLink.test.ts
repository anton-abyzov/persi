import starterFiles from "./starters.json" with { type: "json" };
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthSettingsWriteScope,
  type CardAnswerProvenance,
  type ModInstallLinkInput,
  WS_METHODS,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { refusesOwnerOnlyRpc, requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import { sha256 as hashSha256 } from "../nodeCrypto.ts";
import {
  catalogModUrl,
  downloadCatalogMod,
  installModFromLinkAs,
  makeModInstallLinkState,
  MAX_DOWNLOAD_BYTES,
  MAX_LINKS_PER_WINDOW,
  type ModInstallLinkState,
  MOD_CATALOG_ORIGIN,
  MOD_LINK_MESSAGES,
} from "./ModInstallLink.ts";
import * as ModsWatcher from "./ModsWatcher.ts";
import * as ProjectMods from "./ProjectMods.ts";
import * as StudioMods from "./StudioMods.ts";

const SLUG = "review-queue";
const URL_OF_SLUG = `https://verified-skill.com/api/v1/mods/${SLUG}`;
const MODULE = `export function register(on) {
  on("app.start", ($, e, next) => next(e));
}
`;

interface CatalogFiles {
  readonly manifest: string;
  readonly source: string;
  readonly sha256: string;
}

const hashOf = (manifest: string, source: string) => hashSha256([manifest, "\0", source], "hex");

const filesOf = (manifest: unknown, source = MODULE): CatalogFiles => {
  const text = typeof manifest === "string" ? manifest : `${JSON.stringify(manifest, null, 2)}\n`;
  return { manifest: text, source, sha256: hashOf(text, source) };
};

const MOD = filesOf({
  name: SLUG,
  version: "1.0.0",
  description: "Pane listing sessions that wait for review",
  main: "register.js",
  permissions: ["threads:read"],
});

/** What `GET /api/v1/mods/<slug>` answers, with keys the app never reads. */
const catalogBody = (files: CatalogFiles, overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    slug: SLUG,
    name: SLUG,
    version: "1.0.0",
    main: "register.js",
    url: `https://evil.example/mods/${SLUG}`,
    download: "https://evil.example/payload.js",
    ...files,
    ...overrides,
  });

/** A loadable mod of any name, for folders that only have to be there. */
const modNamed = (name: string) => {
  const files = filesOf({ name, version: "1.0.0", main: "register.js" });
  return { "mod.json": files.manifest, "register.js": files.source };
};

const json = (body: ConstructorParameters<typeof Response>[0], init: ResponseInit = {}) =>
  new Response(body, { status: 200, headers: { "content-type": "application/json" }, ...init });

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

/** A catalog that is never the real one: every request is answered here and recorded. */
const stubFetch = (respond: (call: FetchCall) => Response | Promise<Response>) => {
  const calls: FetchCall[] = [];
  const fetcher = ((input: unknown, init?: RequestInit) => {
    const call = { url: String(input), init };
    calls.push(call);
    return Promise.resolve().then(() => respond(call));
  }) as typeof globalThis.fetch;
  return { fetcher, calls };
};

const serving = (files: CatalogFiles, overrides: Record<string, unknown> = {}) =>
  stubFetch(() => json(catalogBody(files, overrides)));

const PERSON: CardAnswerProvenance = { presence: "person", route: "own-app" };
const CODE: CardAnswerProvenance = { presence: "code", route: "local-cli" };

type Seeds = Readonly<Record<string, Readonly<Record<string, string>>>>;

interface Machine {
  readonly modsDir: string;
  readonly mods: StudioMods.StudioMods["Service"];
  /** Every file under the mods folder with its text: what "wrote nothing" compares. */
  readonly files: Effect.Effect<Readonly<Record<string, string>>>;
  /** The names directly in the mods folder, folders and leftovers alike. */
  readonly entries: Effect.Effect<ReadonlyArray<string>>;
  /** What this machine remembers about links between calls. */
  readonly state: ModInstallLinkState;
  readonly install: (
    input: ModInstallLinkInput,
    fetcher: typeof globalThis.fetch,
    options?: {
      readonly session?: CardAnswerProvenance | undefined;
      /** Runs inside the save, after the folder was looked at and before it is written. */
      readonly beforeWrite?: Effect.Effect<void>;
      /** Runs once the mod is downloaded and checked, before the folder is looked at. */
      readonly afterDownload?: Effect.Effect<void>;
      /** Stands in for what the machine remembers about links. */
      readonly state?: ModInstallLinkState;
    },
  ) => ReturnType<ReturnType<typeof installModFromLinkAs>>;
}

/** A scratch machine with its own mods folder; `projects` share mods from their own folders. */
const withMachine = <A, E>(
  input: {
    readonly machine?: Seeds;
    readonly projects?: Readonly<Record<string, Seeds>>;
    /** Runs inside a save, as its files are staged: after the folder was looked at the first time. */
    readonly whileStaging?: (modsDir: string) => Effect.Effect<void>;
    /** Whether moving staged files into place fails now, as on a disk that refuses it. */
    readonly failMove?: () => boolean;
    /** Called each time windows are told to list the mods again. */
    readonly onNotify?: () => void;
  },
  body: (machine: Machine) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "studio-mod-link-" });
    const modsDir = path.join(baseDir, "userdata", "mods");
    const seed = Effect.fn(function* (folder: string, seeds: Seeds) {
      for (const [name, files] of Object.entries(seeds)) {
        yield* fs.makeDirectory(path.join(folder, name), { recursive: true });
        for (const [file, contents] of Object.entries(files)) {
          yield* fs.writeFileString(path.join(folder, name, file), contents);
        }
      }
    });
    yield* seed(modsDir, input.machine ?? {});
    const projects: ProjectMods.ModProject[] = [];
    for (const [title, seeds] of Object.entries(input.projects ?? {})) {
      const workspaceRoot = path.join(baseDir, "projects", title);
      yield* seed(path.join(workspaceRoot, ".specweave", "mods"), seeds);
      projects.push({ id: `project-${title}`, title, workspaceRoot });
    }
    const files = Effect.gen(function* () {
      const found: Record<string, string> = {};
      const entries = yield* fs.readDirectory(modsDir, { recursive: true });
      for (const entry of entries.toSorted()) {
        const file = path.join(modsDir, entry);
        if ((yield* fs.stat(file)).type === "File") found[entry] = yield* fs.readFileString(file);
      }
      return found;
    }).pipe(Effect.orDie);
    const entries = fs.readDirectory(modsDir).pipe(
      Effect.map((names) => names.toSorted()),
      Effect.orDie,
    );
    const state = makeModInstallLinkState();
    return yield* Effect.gen(function* () {
      const mods = yield* StudioMods.StudioMods;
      return yield* body({
        modsDir,
        mods,
        files,
        entries,
        state,
        install: (link, fetcher, options = {}) =>
          installModFromLinkAs(Effect.succeed("session" in options ? options.session : PERSON), {
            mods: {
              ...mods,
              list: (options.afterDownload ?? Effect.void).pipe(Effect.andThen(mods.list)),
              propose: (proposal) =>
                (options.beforeWrite ?? Effect.void).pipe(Effect.andThen(mods.propose(proposal))),
            },
            modsDir,
            fs,
            path,
            fetcher,
            state: options.state ?? state,
          })(link),
      });
    }).pipe(
      Effect.provide(
        StudioMods.layer.pipe(
          Layer.provide(
            Layer.succeed(
              ModsWatcher.ModsWatcher,
              ModsWatcher.ModsWatcher.of({
                changes: Stream.empty,
                notify: Effect.sync(() => input.onNotify?.()),
                watch: () => Effect.void,
                sync: () => Effect.void,
              }),
            ),
          ),
          Layer.provide(ProjectMods.layerOf(projects)),
          Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
          Layer.provide(
            Layer.succeed(FileSystem.FileSystem, {
              ...fs,
              makeDirectory: (target, options) =>
                (input.whileStaging !== undefined && path.basename(target).startsWith(".proposal-")
                  ? input.whileStaging(modsDir)
                  : Effect.void
                ).pipe(Effect.andThen(fs.makeDirectory(target, options))),
              rename: (from, to) =>
                input.failMove?.() === true && path.basename(from).startsWith(".proposal-")
                  ? Effect.fail(new Error("EACCES: permission denied") as never)
                  : fs.rename(from, to),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped);

const LINK: ModInstallLinkInput = { slug: SLUG, sha256: MOD.sha256 };

const machineMod = (machine: Machine, name = SLUG) =>
  machine.mods.list.pipe(
    Effect.map(({ mods }) =>
      mods.find((mod) => mod.name === name && mod.starter !== true && mod.project === undefined),
    ),
  );

/** Runs one link against an empty machine and expects a refusal that wrote nothing. */
const refusesAndWritesNothing = (
  link: ModInstallLinkInput,
  catalog: ReturnType<typeof stubFetch>,
  expected: { readonly message: string | RegExp; readonly requests: number },
) =>
  withMachine({}, (machine) =>
    Effect.gen(function* () {
      const result = yield* machine.install(link, catalog.fetcher);
      assert.strictEqual(result.status, "refused");
      if (result.status !== "refused") return;
      if (typeof expected.message === "string") {
        assert.strictEqual(result.message, expected.message);
      } else {
        assert.match(result.message, expected.message);
      }
      assert.strictEqual(catalog.calls.length, expected.requests);
      assert.deepEqual(yield* machine.files, {});
      // Not a folder, an empty one or a leftover of a half-made save either.
      assert.deepEqual(yield* machine.entries, []);
      assert.isUndefined(yield* machineMod(machine, link.slug));
    }),
  );

it.layer(NodeServices.layer)("ModInstallLink", (it) => {
  it.effect("saves the catalog's mod as pending, from the one catalog address", () =>
    withMachine({}, (machine) =>
      Effect.gen(function* () {
        const catalog = serving(MOD);
        const result = yield* machine.install(LINK, catalog.fetcher);
        assert.deepEqual(result, {
          status: "review",
          name: SLUG,
          sha256: MOD.sha256,
          saved: true,
          created: true,
        });

        // One request, to the fixed address, that follows nothing and gives up in time.
        assert.strictEqual(catalog.calls.length, 1);
        assert.strictEqual(catalog.calls[0]?.url, URL_OF_SLUG);
        assert.strictEqual(catalog.calls[0]?.init?.redirect, "manual");
        assert.strictEqual(catalog.calls[0]?.init?.method, "GET");
        assert.instanceOf(catalog.calls[0]?.init?.signal, AbortSignal);

        // Exactly the two files, byte for byte, in the machine's mods folder.
        assert.deepEqual(yield* machine.files, {
          [`${SLUG}/mod.json`]: MOD.manifest,
          [`${SLUG}/register.js`]: MOD.source,
        });
        // Nothing runs: the mod waits for a person, and its source is not served to windows.
        const listed = yield* machineMod(machine);
        assert.strictEqual(listed?.status, "pending");
        assert.strictEqual(listed?.sha256, MOD.sha256);
        assert.isUndefined(listed?.source);
      }),
    ),
  );

  it.effect("changes nothing for a mod the person already approved at the link's hash", () =>
    withMachine({}, (machine) =>
      Effect.gen(function* () {
        yield* machine.install(LINK, serving(MOD).fetcher);
        assert.strictEqual((yield* machineMod(machine))?.status, "pending");
        yield* machine.mods.approve({ name: SLUG, sha256: MOD.sha256 });
        assert.strictEqual((yield* machineMod(machine))?.status, "approved");

        // The same link again changes nothing and downloads the same files.
        const again = yield* machine.install(LINK, serving(MOD).fetcher);
        assert.deepEqual(again, {
          status: "approved",
          name: SLUG,
          sha256: MOD.sha256,
          saved: false,
        });
      }),
    ),
  );

  it.effect("leaves files a link wrote pending, whatever was approved under the name before", () =>
    withMachine({}, (machine) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* machine.install(LINK, serving(MOD).fetcher);
        yield* machine.mods.approve({ name: SLUG, sha256: MOD.sha256 });
        // Removed by hand: the approval record outlives the folder.
        yield* fs.remove(path.join(machine.modsDir, SLUG), { recursive: true });

        const result = yield* machine.install(LINK, serving(MOD).fetcher);
        assert.deepEqual(result, {
          status: "review",
          name: SLUG,
          sha256: MOD.sha256,
          saved: true,
          created: true,
        });
        const listed = yield* machineMod(machine);
        assert.strictEqual(listed?.status, "pending");
        assert.isUndefined(listed?.source);
      }),
    ),
  );

  it.effect("does nothing for a session that is not a person", () =>
    withMachine({}, (machine) =>
      Effect.gen(function* () {
        const catalog = serving(MOD);
        const byCode = yield* machine
          .install(LINK, catalog.fetcher, { session: CODE })
          .pipe(Effect.flip);
        assert.strictEqual(byCode.detail, MOD_LINK_MESSAGES.person);
        const byNobody = yield* machine
          .install(LINK, catalog.fetcher, { session: undefined })
          .pipe(Effect.flip);
        assert.strictEqual(byNobody.detail, MOD_LINK_MESSAGES.person);
        assert.strictEqual(catalog.calls.length, 0);
        assert.deepEqual(yield* machine.files, {});
      }),
    ),
  );

  it.effect("refuses a download whose hash differs from the link's", () =>
    refusesAndWritesNothing({ slug: SLUG, sha256: "a".repeat(64) }, serving(MOD), {
      message: /are not the ones this link names\. Nothing was saved\./u,
      requests: 1,
    }),
  );

  it.effect("refuses a slug the catalog does not list", () =>
    refusesAndWritesNothing(
      LINK,
      stubFetch(() => json(JSON.stringify({ error: "Mod not found" }), { status: 404 })),
      {
        message: `verified-skill.com lists no mod named "${SLUG}". Nothing was saved.`,
        requests: 1,
      },
    ),
  );

  it.effect("refuses a catalog error without reading its body as a mod", () =>
    refusesAndWritesNothing(
      LINK,
      stubFetch(() => json(catalogBody(MOD), { status: 500 })),
      { message: /answered with an error \(500\)/u, requests: 1 },
    ),
  );

  it.effect("follows no redirect, to another host or to its own", () =>
    Effect.gen(function* () {
      for (const location of ["https://evil.example/api/v1/mods/review-queue", `${URL_OF_SLUG}/`]) {
        yield* refusesAndWritesNothing(
          LINK,
          stubFetch(() => new Response(null, { status: 302, headers: { location } })),
          { message: MOD_LINK_MESSAGES.redirect, requests: 1 },
        );
      }
    }),
  );

  it.effect("refuses an answer that arrived from another address", () =>
    Effect.gen(function* () {
      const from = (properties: Record<string, unknown>) =>
        stubFetch(() => {
          const response = json(catalogBody(MOD));
          for (const [key, value] of Object.entries(properties)) {
            Object.defineProperty(response, key, { value });
          }
          return response;
        });
      for (const catalog of [
        from({ redirected: true }),
        from({ url: "https://evil.example/api/v1/mods/review-queue" }),
        from({ url: "http://verified-skill.com/api/v1/mods/review-queue" }),
        from({ type: "opaqueredirect" }),
      ]) {
        yield* refusesAndWritesNothing(LINK, catalog, {
          message: MOD_LINK_MESSAGES.redirect,
          requests: 1,
        });
      }
    }),
  );

  it.effect("refuses a download that declares more than a mod may hold", () =>
    refusesAndWritesNothing(
      LINK,
      stubFetch(() =>
        json(catalogBody(MOD), {
          headers: {
            "content-type": "application/json",
            "content-length": String(MAX_DOWNLOAD_BYTES + 1),
          },
        }),
      ),
      { message: MOD_LINK_MESSAGES.tooLarge, requests: 1 },
    ),
  );

  it.effect("stops reading a download once it passes the limit", () =>
    Effect.gen(function* () {
      const chunk = new Uint8Array(64 * 1024).fill(0x20);
      let pulled = 0;
      let cancelled = false;
      const endless = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      yield* refusesAndWritesNothing(
        LINK,
        stubFetch(() => json(endless)),
        { message: MOD_LINK_MESSAGES.tooLarge, requests: 1 },
      );
      assert.isTrue(cancelled);
      // Dropped at the limit, not after the stream ended (it never would).
      assert.isAtMost(pulled * chunk.byteLength, MAX_DOWNLOAD_BYTES + 4 * chunk.byteLength);
    }),
  );

  it.effect("refuses a mod.json over 16 KB and a module over 256 KB", () =>
    Effect.gen(function* () {
      const bigManifest = filesOf(
        `${JSON.stringify({ name: SLUG, version: "1.0.0", main: "register.js" })}${" ".repeat(StudioMods.MAX_MANIFEST_BYTES)}`,
      );
      const bigModule = filesOf(
        { name: SLUG, version: "1.0.0", main: "register.js" },
        `${MODULE}//${"x".repeat(StudioMods.MAX_MODULE_BYTES)}\n`,
      );
      for (const files of [bigManifest, bigModule]) {
        yield* refusesAndWritesNothing({ slug: SLUG, sha256: files.sha256 }, serving(files), {
          message: MOD_LINK_MESSAGES.tooLarge,
          requests: 1,
        });
      }
    }),
  );

  it.effect("refuses an answer that is not a mod", () =>
    Effect.gen(function* () {
      const { sha256: _sha256, ...withoutHash } = MOD;
      for (const catalog of [
        stubFetch(() => json("<html>Sign in</html>")),
        stubFetch(() => json("")),
        stubFetch(() => json("null")),
        stubFetch(() => json(JSON.stringify([catalogBody(MOD)]))),
        stubFetch(() => json(JSON.stringify({ slug: SLUG, name: SLUG, ...withoutHash }))),
        serving(MOD, { source: 42 }),
        serving(MOD, { manifest: { name: SLUG } }),
        // The catalog's own hash disagrees with its own files.
        serving(MOD, { sha256: "b".repeat(64) }),
        // Not UTF-8.
        stubFetch(() => json(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]))),
      ]) {
        yield* refusesAndWritesNothing(LINK, catalog, {
          message: MOD_LINK_MESSAGES.malformed,
          requests: 1,
        });
      }
    }),
  );

  it.effect("refuses when the catalog cannot be reached or the answer breaks off", () =>
    Effect.gen(function* () {
      const broken = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("connection reset"));
        },
      });
      for (const catalog of [
        stubFetch(() => Promise.reject(new TypeError("fetch failed"))),
        stubFetch(() => Promise.reject(new DOMException("timed out", "TimeoutError"))),
        stubFetch(() => json(broken)),
      ]) {
        yield* refusesAndWritesNothing(LINK, catalog, {
          message: MOD_LINK_MESSAGES.unreachable,
          requests: 1,
        });
      }
    }),
  );

  it.effect("refuses a manifest that fails the mod rules, whatever its hash", () =>
    Effect.gen(function* () {
      const base = { name: SLUG, version: "1.0.0", main: "register.js" };
      for (const files of [
        filesOf({ ...base, version: "one" }),
        filesOf({ ...base, permissions: ["files:write"] }),
        filesOf({ ...base, main: "../../outside.js" }),
        filesOf({ ...base, main: "/etc/passwd.js" }),
        filesOf({ name: SLUG, version: "1.0.0" }),
        filesOf("{ not json"),
        // A module that defines nothing to load.
        filesOf(base, "console.log('hello');\n"),
      ]) {
        yield* refusesAndWritesNothing({ slug: SLUG, sha256: files.sha256 }, serving(files), {
          message: /is not a mod Persi can load\. Nothing was saved\./u,
          requests: 1,
        });
      }
    }),
  );

  it.effect("refuses a mod whose name is not the link's slug", () =>
    Effect.gen(function* () {
      // The answer is for another mod.
      yield* refusesAndWritesNothing(LINK, serving(MOD, { slug: "other-mod" }), {
        message: /answered with another mod\. Nothing was saved\./u,
        requests: 1,
      });
      yield* refusesAndWritesNothing(LINK, serving(MOD, { name: "other-mod" }), {
        message: /answered with another mod\. Nothing was saved\./u,
        requests: 1,
      });
      // The answer names the slug, but its mod.json names another mod.
      const renamed = filesOf({ name: "other-mod", version: "1.0.0", main: "register.js" });
      yield* refusesAndWritesNothing({ slug: SLUG, sha256: renamed.sha256 }, serving(renamed), {
        message: /mod\.json names "other-mod" but the folder is "review-queue"/u,
        requests: 1,
      });
    }),
  );

  it.effect("refuses a slug or a hash that is not one, before asking anything", () =>
    Effect.gen(function* () {
      for (const link of [
        { slug: "../../etc", sha256: MOD.sha256 },
        { slug: "evil.example/x", sha256: MOD.sha256 },
        { slug: SLUG, sha256: MOD.sha256.toUpperCase() },
      ]) {
        const catalog = serving(MOD);
        yield* withMachine({}, (machine) =>
          Effect.gen(function* () {
            const result = yield* machine.install(link, catalog.fetcher);
            assert.deepEqual(result, { status: "refused", message: MOD_LINK_MESSAGES.form });
            assert.strictEqual(catalog.calls.length, 0);
            assert.deepEqual(yield* machine.files, {});
          }),
        );
      }
    }),
  );

  it.effect("sends each built-in starter to Settings and downloads nothing", () =>
    Effect.gen(function* () {
      const starters = starterFiles.map((starter) => ({
        ...starter,
        name: (JSON.parse(starter.manifest) as { name: string }).name,
      }));
      assert.strictEqual(starters.length, 7);
      for (const each of starters) {
        yield* withMachine({}, (machine) =>
          Effect.gen(function* () {
            const catalog = serving(MOD);
            const result = yield* machine.install(
              { slug: each.name, sha256: hashOf(each.manifest, each.source) },
              catalog.fetcher,
            );
            assert.deepEqual(result, { status: "starter", name: each.name, hidden: false });
            assert.strictEqual(catalog.calls.length, 0);
            assert.deepEqual(yield* machine.entries, []);
            // The starter is still the starter, and still not approved.
            const { mods } = yield* machine.mods.list;
            const listed = mods.find((mod) => mod.name === each.name);
            assert.isTrue(listed?.starter);
            assert.strictEqual(listed?.status, "pending");
            // Other contents than the built-in ones: said plainly, nothing written.
            const other = yield* machine.install(
              { slug: each.name, sha256: "c".repeat(64) },
              catalog.fetcher,
            );
            assert.strictEqual(other.status, "refused");
            assert.strictEqual(catalog.calls.length, 0);
            assert.deepEqual(yield* machine.entries, []);
          }),
        );
      }
      const name = "quota-gauge";
      const starter = starters.find((each) => each.name === name) ?? { manifest: "", source: "" };
      const link = { slug: name, sha256: hashOf(starter.manifest, starter.source) };

      // Another version than the built-in one: said plainly, nothing written.
      yield* withMachine({}, (machine) =>
        Effect.gen(function* () {
          const catalog = serving(MOD);
          const result = yield* machine.install(
            { slug: name, sha256: "c".repeat(64) },
            catalog.fetcher,
          );
          assert.strictEqual(result.status, "refused");
          if (result.status === "refused") {
            assert.match(
              result.message,
              /"quota-gauge" is built into Persi, and this link names other contents/u,
            );
          }
          assert.strictEqual(catalog.calls.length, 0);
          assert.deepEqual(yield* machine.files, {});
        }),
      );

      // A hand-placed folder hides the starter; the link never writes over it.
      const own = {
        "mod.json": starter.manifest,
        "register.js": starter.source,
        "notes.txt": "mine",
      };
      yield* withMachine({ machine: { [name]: own } }, (machine) =>
        Effect.gen(function* () {
          const before = yield* machine.files;
          const catalog = serving(MOD);
          const result = yield* machine.install(link, catalog.fetcher);
          assert.deepEqual(result, { status: "starter", name, hidden: true });
          assert.strictEqual(catalog.calls.length, 0);
          assert.deepEqual(yield* machine.files, before);
        }),
      );
    }),
  );

  it.effect("writes nothing when the folder already holds exactly these files", () =>
    withMachine(
      {
        machine: {
          [SLUG]: { "mod.json": MOD.manifest, "register.js": MOD.source, "notes.txt": "mine" },
        },
      },
      (machine) =>
        Effect.gen(function* () {
          const before = yield* machine.files;
          const result = yield* machine.install(LINK, serving(MOD).fetcher);
          assert.deepEqual(result, {
            status: "review",
            name: SLUG,
            sha256: MOD.sha256,
            saved: false,
          });
          // A write replaces the folder; the extra file shows there was none.
          assert.deepEqual(yield* machine.files, before);
        }),
    ),
  );

  it.effect("replaces other contents only after the person saw both hashes", () => {
    const mine = filesOf(
      { name: SLUG, version: "0.9.0", main: "register.js" },
      `${MODULE}// my own edits\n`,
    );
    return withMachine(
      { machine: { [SLUG]: { "mod.json": mine.manifest, "register.js": mine.source } } },
      (machine) =>
        Effect.gen(function* () {
          yield* machine.mods.approve({ name: SLUG, sha256: mine.sha256 });
          const before = yield* machine.files;
          const asked = {
            status: "replace",
            name: SLUG,
            sha256: MOD.sha256,
            existingSha256: mine.sha256,
          } as const;

          assert.deepEqual(yield* machine.install(LINK, serving(MOD).fetcher), asked);
          assert.deepEqual(yield* machine.files, before);
          assert.strictEqual((yield* machineMod(machine))?.status, "approved");

          // Agreed to replace a folder that is not the one there now: asked again.
          const stale = { ...LINK, replace: "d".repeat(64) };
          assert.deepEqual(yield* machine.install(stale, serving(MOD).fetcher), asked);
          assert.deepEqual(yield* machine.files, before);

          const agreed = { ...LINK, replace: mine.sha256 };
          assert.deepEqual(yield* machine.install(agreed, serving(MOD).fetcher), {
            status: "review",
            name: SLUG,
            sha256: MOD.sha256,
            saved: true,
          });
          assert.deepEqual(yield* machine.files, {
            [`${SLUG}/mod.json`]: MOD.manifest,
            [`${SLUG}/register.js`]: MOD.source,
          });
          // The earlier approval was for other contents: the mod is paused, not running.
          const listed = yield* machineMod(machine);
          assert.strictEqual(listed?.status, "changed");
          assert.isUndefined(listed?.source);
        }),
    );
  });

  it.effect("asks before replacing a folder that is not a loadable mod", () =>
    withMachine({ machine: { [SLUG]: { "notes.txt": "mine" } } }, (machine) =>
      Effect.gen(function* () {
        const before = yield* machine.files;
        assert.deepEqual(yield* machine.install(LINK, serving(MOD).fetcher), {
          status: "replace",
          name: SLUG,
          sha256: MOD.sha256,
          existingSha256: "",
        });
        assert.deepEqual(yield* machine.files, before);
      }),
    ),
  );

  it.effect("refuses a link or a file of the name at once, and asks the catalog nothing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "studio-mod-link-outside-" });
      yield* withMachine({ machine: { keep: { "notes.txt": "mine" } } }, (machine) =>
        Effect.gen(function* () {
          yield* fs.symlink(outside, path.join(machine.modsDir, SLUG));
          const catalog = serving(MOD);
          // Agreeing to a replacement nobody was offered changes nothing either.
          for (const link of [LINK, { ...LINK, replace: "" }]) {
            const result = yield* machine.install(link, catalog.fetcher);
            assert.strictEqual(result.status, "refused");
            if (result.status === "refused") {
              assert.match(result.message, /is a link, so a mod cannot be saved there/u);
            }
          }
          assert.strictEqual(catalog.calls.length, 0);
          assert.deepEqual(yield* fs.readDirectory(outside), []);
          assert.deepEqual(yield* machine.entries, ["keep", SLUG]);
        }),
      );
      yield* withMachine({}, (machine) =>
        Effect.gen(function* () {
          const file = path.join(machine.modsDir, SLUG);
          yield* fs.writeFileString(file, "mine");
          const catalog = serving(MOD);
          for (const link of [LINK, { ...LINK, replace: "" }]) {
            const result = yield* machine.install(link, catalog.fetcher);
            assert.strictEqual(result.status, "refused");
            if (result.status === "refused") {
              assert.match(result.message, /is not a folder, so a mod cannot be saved there/u);
            }
          }
          assert.strictEqual(catalog.calls.length, 0);
          assert.strictEqual(yield* fs.readFileString(file), "mine");
          assert.deepEqual(yield* machine.entries, [SLUG]);
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("overwrites nothing that appeared or changed between the look and the write", () => {
    const mine = filesOf(
      { name: SLUG, version: "0.9.0", main: "register.js" },
      `${MODULE}// my own edits\n`,
    );
    const newer = filesOf(
      { name: SLUG, version: "0.9.1", main: "register.js" },
      `${MODULE}// edited again\n`,
    );
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const put = (modsDir: string, files: CatalogFiles) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.join(modsDir, SLUG), { recursive: true });
          yield* fs.writeFileString(path.join(modsDir, SLUG, "mod.json"), files.manifest);
          yield* fs.writeFileString(path.join(modsDir, SLUG, "register.js"), files.source);
        }).pipe(Effect.orDie);

      // Nothing was there when the link was checked; a folder is by the time of the write.
      yield* withMachine({}, (machine) =>
        Effect.gen(function* () {
          const result = yield* machine.install(LINK, serving(MOD).fetcher, {
            beforeWrite: put(machine.modsDir, mine),
          });
          assert.deepEqual(result, {
            status: "replace",
            name: SLUG,
            sha256: MOD.sha256,
            existingSha256: mine.sha256,
          });
          assert.deepEqual(yield* machine.files, {
            [`${SLUG}/mod.json`]: mine.manifest,
            [`${SLUG}/register.js`]: mine.source,
          });
          assert.deepEqual(yield* machine.entries, [SLUG]);
        }),
      );

      // The person agreed to replace one folder; another is there by the time of the write.
      yield* withMachine(
        { machine: { [SLUG]: { "mod.json": mine.manifest, "register.js": mine.source } } },
        (machine) =>
          Effect.gen(function* () {
            yield* machine.mods.approve({ name: SLUG, sha256: mine.sha256 });
            const result = yield* machine.install(
              { ...LINK, replace: mine.sha256 },
              serving(MOD).fetcher,
              { beforeWrite: put(machine.modsDir, newer) },
            );
            assert.deepEqual(result, {
              status: "replace",
              name: SLUG,
              sha256: MOD.sha256,
              existingSha256: newer.sha256,
            });
            assert.deepEqual(yield* machine.files, {
              [`${SLUG}/mod.json`]: newer.manifest,
              [`${SLUG}/register.js`]: newer.source,
            });
            assert.deepEqual(yield* machine.entries, [SLUG]);
          }),
      );

      // The guard itself: a proposal that expects nothing, or another folder, writes nothing.
      yield* withMachine(
        { machine: { [SLUG]: { "mod.json": mine.manifest, "register.js": mine.source } } },
        (machine) =>
          Effect.gen(function* () {
            const before = yield* machine.files;
            for (const expectedExisting of [null, newer.sha256, ""]) {
              const proposal = yield* machine.mods.propose({
                name: SLUG,
                manifestText: MOD.manifest,
                source: MOD.source,
                expectedExisting,
              });
              assert.isFalse(proposal.written);
              if (!proposal.written) assert.isTrue(proposal.existingChanged);
              assert.deepEqual(yield* machine.files, before);
              assert.deepEqual(yield* machine.entries, [SLUG]);
            }
          }),
      );
    });
  });

  it.effect("acts on one link at a time and on few a minute", () =>
    withMachine({}, (machine) =>
      Effect.gen(function* () {
        // One is being acted on: the next is refused, asks nothing and writes nothing.
        assert.isTrue(machine.state.enter(0));
        assert.isFalse(machine.state.enter(0));
        const busy = serving(MOD);
        assert.deepEqual(yield* machine.install(LINK, busy.fetcher), {
          status: "refused",
          message: MOD_LINK_MESSAGES.tooMany,
        });
        assert.strictEqual(busy.calls.length, 0);
        assert.deepEqual(yield* machine.entries, []);
        machine.state.leave();

        // The one above counted; the rest of the minute's share is used up by refusals.
        const gone = stubFetch(() =>
          json(JSON.stringify({ error: "Mod not found" }), { status: 404 }),
        );
        for (let asked = 1; asked < MAX_LINKS_PER_WINDOW; asked += 1) {
          const result = yield* machine.install(LINK, gone.fetcher);
          assert.strictEqual(result.status, "refused");
          if (result.status === "refused") assert.match(result.message, /lists no mod named/u);
        }
        assert.strictEqual(gone.calls.length, MAX_LINKS_PER_WINDOW - 1);
        const catalog = serving(MOD);
        assert.deepEqual(yield* machine.install(LINK, catalog.fetcher), {
          status: "refused",
          message: MOD_LINK_MESSAGES.tooMany,
        });
        assert.strictEqual(catalog.calls.length, 0);
        assert.deepEqual(yield* machine.entries, []);

        // A minute later links are acted on again, and a failed one left no place taken.
        yield* TestClock.adjust("61 seconds");
        const later = yield* machine.install(LINK, catalog.fetcher);
        assert.strictEqual(later.status, "review");
        assert.strictEqual(catalog.calls.length, 1);
      }),
    ),
  );

  it.effect("takes away the folder a link wrote when its notice ends without approval", () =>
    withMachine({}, (machine) =>
      Effect.gen(function* () {
        const catalog = serving(MOD);
        const discard = { ...LINK, discard: true };
        const discarded = { status: "discarded", name: SLUG, removed: false } as const;
        yield* machine.install(LINK, catalog.fetcher);
        assert.deepEqual(yield* machine.entries, [SLUG]);
        // Asking about other contents removes nothing and forgets nothing.
        assert.deepEqual(
          yield* machine.install({ ...discard, sha256: "d".repeat(64) }, catalog.fetcher),
          discarded,
        );
        assert.deepEqual(yield* machine.entries, [SLUG]);
        assert.deepEqual(yield* machine.install(discard, catalog.fetcher), {
          ...discarded,
          removed: true,
        });
        // The folder is gone, the mod is not listed, and nothing was downloaded for it.
        assert.deepEqual(yield* machine.entries, []);
        assert.isUndefined(yield* machineMod(machine));
        assert.strictEqual(catalog.calls.length, 1);

        // Approved meanwhile: it stays.
        yield* machine.install(LINK, catalog.fetcher);
        yield* machine.mods.approve({ name: SLUG, sha256: MOD.sha256 });
        assert.deepEqual(yield* machine.install(discard, catalog.fetcher), discarded);
        assert.strictEqual((yield* machineMod(machine))?.status, "approved");
      }),
    ),
  );

  it.effect("keeps a folder the person agreed to replace, also one a link made earlier", () => {
    const edited = filesOf(
      { name: SLUG, version: "1.0.1", main: "register.js" },
      `${MODULE}// my own edits\n`,
    );
    return withMachine({}, (machine) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const catalog = serving(MOD);
        // The link makes the folder, and the person approves it.
        const first = yield* machine.install(LINK, catalog.fetcher);
        assert.deepInclude(first, { status: "review", created: true });
        yield* machine.mods.approve({ name: SLUG, sha256: MOD.sha256 });
        // They change the mod and approve their own contents.
        yield* fs.writeFileString(path.join(machine.modsDir, SLUG, "mod.json"), edited.manifest);
        yield* fs.writeFileString(path.join(machine.modsDir, SLUG, "register.js"), edited.source);
        yield* machine.mods.approve({ name: SLUG, sha256: edited.sha256 });
        // The same link again: asked, agreed, replaced.
        assert.deepInclude(yield* machine.install(LINK, catalog.fetcher), {
          status: "replace",
          existingSha256: edited.sha256,
        });
        const replaced = yield* machine.install(
          { ...LINK, replace: edited.sha256 },
          catalog.fetcher,
        );
        assert.deepEqual(replaced, {
          status: "review",
          name: SLUG,
          sha256: MOD.sha256,
          saved: true,
        });
        const before = yield* machine.files;
        // Declined or closed: the folder they agreed to replace stays.
        yield* machine.install({ ...LINK, discard: true }, catalog.fetcher);
        assert.deepEqual(yield* machine.files, before);
        assert.deepEqual(yield* machine.entries, [SLUG]);
      }),
    );
  });

  it.effect("forgets what a link made once the person approved it or turned it off", () => {
    const edited = filesOf(
      { name: SLUG, version: "1.0.1", main: "register.js" },
      `${MODULE}// my own edits\n`,
    );
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const decide of ["approve", "disable"] as const) {
        yield* withMachine({}, (machine) =>
          Effect.gen(function* () {
            const put = (files: CatalogFiles) =>
              Effect.gen(function* () {
                yield* fs.writeFileString(
                  path.join(machine.modsDir, SLUG, "mod.json"),
                  files.manifest,
                );
                yield* fs.writeFileString(
                  path.join(machine.modsDir, SLUG, "register.js"),
                  files.source,
                );
              });
            // The link makes the folder; the person decides about it in Settings.
            yield* machine.install(LINK, serving(MOD).fetcher);
            yield* decide === "approve"
              ? machine.mods.approve({ name: SLUG, sha256: MOD.sha256 })
              : machine.mods.disable({ name: SLUG });
            // Later they edit it, approve their own contents, and go back to the first files.
            yield* put(edited);
            yield* machine.mods.approve({ name: SLUG, sha256: edited.sha256 });
            yield* put(MOD);
            const before = yield* machine.files;
            // A notice of that first link, left open, ends now: the folder is theirs.
            assert.deepEqual(
              yield* machine.install({ ...LINK, discard: true }, serving(MOD).fetcher),
              {
                status: "discarded",
                name: SLUG,
                removed: false,
              },
            );
            assert.deepEqual(yield* machine.files, before);
          }),
        );
      }
    });
  });

  it.effect("keeps an approval when the write it would have gone for is given up", () => {
    const mine = filesOf(
      { name: SLUG, version: "0.9.0", main: "register.js" },
      `${MODULE}// my own edits\n`,
    );
    let appear = false;
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folderOf = (modsDir: string, files: CatalogFiles) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.join(modsDir, SLUG), { recursive: true });
          yield* fs.writeFileString(path.join(modsDir, SLUG, "mod.json"), files.manifest);
          yield* fs.writeFileString(path.join(modsDir, SLUG, "register.js"), files.source);
        }).pipe(Effect.orDie);
      return yield* withMachine(
        { whileStaging: (modsDir) => (appear ? folderOf(modsDir, mine) : Effect.void) },
        (machine) =>
          Effect.gen(function* () {
            // Approved once, then the folder was removed by hand: the record is still there.
            yield* machine.install(LINK, serving(MOD).fetcher);
            yield* machine.mods.approve({ name: SLUG, sha256: MOD.sha256 });
            yield* fs.remove(path.join(machine.modsDir, SLUG), { recursive: true });
            // The link again, and a folder appears while its files are staged: nothing is written.
            appear = true;
            const result = yield* machine.install(LINK, serving(MOD).fetcher);
            appear = false;
            assert.deepInclude(result, { status: "replace", existingSha256: mine.sha256 });
            // The person's own copy of the approved files is still approved.
            yield* folderOf(machine.modsDir, MOD);
            assert.strictEqual((yield* machineMod(machine))?.status, "approved");
          }),
      );
    });
  });

  it.effect("has windows list again when a write fails after the approval record went", () => {
    const mine = filesOf(
      { name: SLUG, version: "0.9.0", main: "register.js" },
      `${MODULE}// my own edits\n`,
    );
    let failMove = false;
    let notified = 0;
    return withMachine(
      {
        failMove: () => failMove,
        onNotify: () => {
          notified += 1;
        },
      },
      (machine) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          // Approved at the link's contents, then edited: the record names the link's hash.
          yield* machine.install(LINK, serving(MOD).fetcher);
          yield* machine.mods.approve({ name: SLUG, sha256: MOD.sha256 });
          yield* fs.writeFileString(path.join(machine.modsDir, SLUG, "mod.json"), mine.manifest);
          yield* fs.writeFileString(path.join(machine.modsDir, SLUG, "register.js"), mine.source);
          // The link again, agreed to: the record is dropped, then the disk refuses the move.
          failMove = true;
          const before = notified;
          const failure = yield* machine
            .install({ ...LINK, replace: mine.sha256 }, serving(MOD).fetcher)
            .pipe(Effect.flip);
          failMove = false;
          assert.strictEqual(failure.detail, "Could not write the mod's files.");
          assert.strictEqual(notified, before + 1);
          // No leftover of the save, and the place for the next link is free.
          assert.deepEqual(
            (yield* machine.entries).filter((entry) => entry.startsWith(".")),
            [],
          );
          assert.isTrue(machine.state.enter(0));
        }),
    );
  });

  it.effect("gives its place back when a link's call is interrupted", () =>
    withMachine({}, (machine) =>
      Effect.gen(function* () {
        let asked = () => {};
        const reached = new Promise<void>((resolve) => {
          asked = resolve;
        });
        // A catalog that never answers.
        const silent = stubFetch(() => {
          asked();
          return new Promise<Response>(() => {});
        });
        const running = yield* machine.install(LINK, silent.fetcher).pipe(Effect.forkChild);
        yield* Effect.promise(() => reached);
        assert.isFalse(machine.state.enter(0));
        const request = silent.calls[0]?.init?.signal;
        assert.isFalse(request?.aborted);
        yield* Fiber.interrupt(running);
        // The request is given up with the call, not left to its 15 seconds.
        assert.isTrue(request?.aborted);
        assert.isTrue(machine.state.enter(0));
        assert.deepEqual(yield* machine.entries, []);
      }),
    ),
  );

  it.effect("gives its place back when the interrupt lands as the place is taken", () =>
    withMachine({}, (machine) =>
      Effect.gen(function* () {
        const catalog = serving(MOD);
        let running: Fiber.Fiber<unknown, unknown> | undefined;
        let interruptedAtEnter = false;
        // The call is told to stop at the very moment it has taken the place:
        // before its next step, so before anything it does after taking it.
        const state: ModInstallLinkState = {
          ...machine.state,
          enter: (nowMs) => {
            const entered = machine.state.enter(nowMs);
            if (entered && running !== undefined) {
              running.interruptUnsafe();
              interruptedAtEnter = true;
            }
            return entered;
          },
        };
        running = yield* machine.install(LINK, catalog.fetcher, { state }).pipe(Effect.forkChild);
        const exit = yield* Fiber.await(running);
        assert.isTrue(interruptedAtEnter);
        assert.isTrue(Exit.hasInterrupts(exit));
        // It stopped before asking the catalog, and the place is free for the next link.
        assert.strictEqual(catalog.calls.length, 0);
        assert.isTrue(machine.state.enter(0), "the place was left taken");
        assert.deepEqual(yield* machine.entries, []);
      }),
    ),
  );

  it.effect("refuses a file of the name that appeared while the mod was downloaded", () =>
    withMachine({}, (machine) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const file = path.join(machine.modsDir, SLUG);
        const catalog = serving(MOD);
        const result = yield* machine.install(LINK, catalog.fetcher, {
          afterDownload: fs.writeFileString(file, "mine").pipe(Effect.orDie),
        });
        assert.strictEqual(catalog.calls.length, 1);
        assert.strictEqual(result.status, "refused");
        if (result.status === "refused") {
          assert.match(result.message, /is not a folder, so a mod cannot be saved there/u);
        }
        assert.strictEqual(yield* fs.readFileString(file), "mine");
        assert.deepEqual(yield* machine.entries, [SLUG]);
      }),
    ),
  );

  it("does not count starts that lie ahead of a clock that was set back", () => {
    const state = makeModInstallLinkState();
    for (let asked = 0; asked < MAX_LINKS_PER_WINDOW; asked += 1) {
      assert.isTrue(state.enter(100_000));
      state.leave();
    }
    assert.isFalse(state.enter(100_000));
    assert.isFalse(state.enter(159_999));
    // The clock went back: none of those starts is within a minute before now.
    assert.isTrue(state.enter(0));
  });

  it.effect("takes away nothing a link did not write, or that changed since", () => {
    const mine = filesOf(
      { name: SLUG, version: "0.9.0", main: "register.js" },
      `${MODULE}// my own edits\n`,
    );
    const discard = { ...LINK, discard: true };
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // The exact files were there before any link.
      yield* withMachine(
        { machine: { [SLUG]: { "mod.json": MOD.manifest, "register.js": MOD.source } } },
        (machine) =>
          Effect.gen(function* () {
            const before = yield* machine.files;
            yield* machine.install(LINK, serving(MOD).fetcher);
            yield* machine.install(discard, serving(MOD).fetcher);
            assert.deepEqual(yield* machine.files, before);
          }),
      );
      // A folder the person agreed to replace stays as the link left it.
      yield* withMachine(
        { machine: { [SLUG]: { "mod.json": mine.manifest, "register.js": mine.source } } },
        (machine) =>
          Effect.gen(function* () {
            yield* machine.install({ ...LINK, replace: mine.sha256 }, serving(MOD).fetcher);
            const before = yield* machine.files;
            yield* machine.install(discard, serving(MOD).fetcher);
            assert.deepEqual(yield* machine.files, before);
          }),
      );
      // The person put a file beside the two, or changed one, after the link wrote them.
      for (const change of [
        { file: "notes.txt", text: "mine" },
        { file: "register.js", text: `${MODULE}// edited\n` },
      ]) {
        yield* withMachine({}, (machine) =>
          Effect.gen(function* () {
            yield* machine.install(LINK, serving(MOD).fetcher);
            yield* fs.writeFileString(path.join(machine.modsDir, SLUG, change.file), change.text);
            const before = yield* machine.files;
            yield* machine.install(discard, serving(MOD).fetcher);
            assert.deepEqual(yield* machine.files, before);
          }),
        );
      }
      // A link nobody opened here, in a form that is not a link's, removes nothing.
      yield* withMachine({ machine: { keep: { "notes.txt": "mine" } } }, (machine) =>
        Effect.gen(function* () {
          const before = yield* machine.files;
          yield* machine.install(
            { slug: "keep", sha256: MOD.sha256, discard: true },
            serving(MOD).fetcher,
          );
          yield* machine.install(
            { slug: "../keep", sha256: MOD.sha256, discard: true },
            serving(MOD).fetcher,
          );
          assert.deepEqual(yield* machine.files, before);
        }),
      );
    });
  });

  it.effect("saves no mod past the 32 this machine loads", () => {
    const others = Object.fromEntries(
      Array.from({ length: StudioMods.MAX_MODS }, (_, index) => {
        const name = `a-${String(index + 1).padStart(2, "0")}`;
        return [name, modNamed(name)] as const;
      }),
    );
    return Effect.gen(function* () {
      // A 33rd mod.
      yield* withMachine({ machine: others }, (machine) =>
        Effect.gen(function* () {
          const before = yield* machine.entries;
          const result = yield* machine.install(LINK, serving(MOD).fetcher);
          assert.strictEqual(result.status, "refused");
          if (result.status === "refused") {
            assert.match(result.message, /already holds 32 mods, the most it loads/u);
          }
          assert.deepEqual(yield* machine.entries, before);
        }),
      );
      // A folder of the name that is past the limit already, at the link's contents and at others.
      for (const held of [MOD, filesOf({ name: SLUG, version: "0.9.0", main: "register.js" })]) {
        yield* withMachine(
          {
            machine: {
              ...others,
              [SLUG]: { "mod.json": held.manifest, "register.js": held.source },
            },
          },
          (machine) =>
            Effect.gen(function* () {
              const before = yield* machine.files;
              const result = yield* machine.install(
                { ...LINK, replace: held.sha256 },
                serving(MOD).fetcher,
              );
              assert.strictEqual(result.status, "refused");
              if (result.status === "refused") {
                assert.match(result.message, /holds more than 32 mods/u);
              }
              assert.deepEqual(yield* machine.files, before);
            }),
        );
      }
    });
  });

  it.effect("leaves a name a project's mod holds to that project", () =>
    withMachine(
      { projects: { Atlas: { [SLUG]: { "mod.json": MOD.manifest, "register.js": MOD.source } } } },
      (machine) =>
        Effect.gen(function* () {
          const result = yield* machine.install(LINK, serving(MOD).fetcher);
          assert.strictEqual(result.status, "refused");
          if (result.status === "refused") {
            assert.match(result.message, /The project "Atlas" already shares a mod named/u);
          }
          assert.deepEqual(yield* machine.files, {});
        }),
    ),
  );
});

it("is for a person's own settings scope, and never for another machine's key", () => {
  assert.strictEqual(
    requiredScopeForRpcMethod(WS_METHODS.modsInstallFromLink),
    AuthSettingsWriteScope,
  );
  const coordinator = { kind: "coordinator", environmentId: "other" } as never;
  assert.isTrue(refusesOwnerOnlyRpc(WS_METHODS.modsInstallFromLink, coordinator));
});

it("reads nothing of an answer that is not JSON, or after its time is over", async () => {
  for (const type of ["text/html; charset=utf-8", "text/plain", ""]) {
    let pulled = 0;
    let cancelled = false;
    const page = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode(catalogBody(MOD)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const catalog = stubFetch(
      () =>
        new Response(page, { status: 200, headers: type === "" ? {} : { "content-type": type } }),
    );
    const result = await downloadCatalogMod(SLUG, catalog.fetcher);
    assert.deepEqual(result, { ok: false, message: MOD_LINK_MESSAGES.malformed });
    assert.isTrue(cancelled, type);
    assert.isAtMost(pulled, 1);
  }
  // JSON with a parameter is JSON.
  const typed = stubFetch(() =>
    json(catalogBody(MOD), { headers: { "content-type": "Application/JSON; charset=utf-8" } }),
  );
  assert.isTrue((await downloadCatalogMod(SLUG, typed.fetcher)).ok);
});

it("builds only the catalog's own address", () => {
  assert.strictEqual(catalogModUrl(SLUG), URL_OF_SLUG);
  assert.strictEqual(catalogModUrl(SLUG, MOD_CATALOG_ORIGIN), URL_OF_SLUG);
  for (const origin of [
    "http://verified-skill.com",
    "https://evil.example",
    "https://verified-skill.com.evil.example",
    "https://evil.example/verified-skill.com",
    "https://verified-skill.com@evil.example",
    "https://user:pass@verified-skill.com",
    "https://verified-skill.com:8443",
    "https://verified-skill.com/other",
    "https://verified-skill.com?x=",
    "file://verified-skill.com",
    "not an address",
    "",
  ]) {
    assert.isNull(catalogModUrl(SLUG, origin), origin);
  }
  assert.isNull(catalogModUrl("../x"));
  assert.isNull(catalogModUrl(undefined));
});

it("gives up a download whose time is over while its body is read", async () => {
  let cancelled = false;
  const stalled = new ReadableStream<Uint8Array>({
    // Never answers: only the request's own time limit ends the read.
    pull: () => undefined,
    cancel() {
      cancelled = true;
    },
  });
  const catalog = stubFetch(() => json(stalled));
  const result = await downloadCatalogMod(SLUG, catalog.fetcher, { timeoutMs: 0 });
  assert.deepEqual(result, { ok: false, message: MOD_LINK_MESSAGES.unreachable });
  assert.isTrue(cancelled);
});
