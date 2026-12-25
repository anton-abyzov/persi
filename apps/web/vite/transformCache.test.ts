// @effect-diagnostics nodeBuiltinImport:off -- The cache under test stores files with node:fs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { transformCacheSalt, withTransformCache } from "./transformCache";

let directory: string;
beforeEach(() => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "transform-cache-"));
});
afterEach(() => {
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

/** A transform that counts its runs and marks its output with the run number. */
const build = (salt: string, always?: (id: string) => boolean) => {
  const runs: Array<string> = [];
  const plugin = withTransformCache(
    {
      transform: {
        filter: "kept",
        async handler(code: string, id: string, _options?: unknown) {
          runs.push(id);
          if (code === "plain") return undefined;
          return { code: `${code}/*run ${runs.length}*/`, map: { sources: [id] } };
        },
      },
    },
    { directory, salt, always },
  );
  const transform = (code: string, id: string, moduleType = "tsx", environment = "client") =>
    plugin.transform.handler.call({ environment: { name: environment } }, code, id, {
      moduleType,
    });
  const end = (error?: Error) => (plugin as unknown as { buildEnd: (error?: Error) => void }).buildEnd(error);
  return { plugin, runs, transform, end };
};

describe("withTransformCache", () => {
  it("answers a later build from disk only for the same text, id, type, environment and salt", async () => {
    const first = build("s1");
    const stored = await first.transform("a", "/src/A.tsx");
    expect(stored).toEqual({ code: "a/*run 1*/", map: { sources: ["/src/A.tsx"] } });
    expect(first.plugin.transform.filter).toBe("kept");

    const second = build("s1");
    expect(await second.transform("a", "/src/A.tsx")).toEqual(stored);
    expect(second.runs).toEqual([]);
    await second.transform("a changed", "/src/A.tsx");
    await second.transform("a", "/src/B.tsx");
    await second.transform("a", "/src/A.tsx", "ts");
    await second.transform("a", "/src/A.tsx", "tsx", "ssr");
    expect(second.runs).toHaveLength(4);

    const third = build("s2");
    await third.transform("a", "/src/A.tsx");
    expect(third.runs).toEqual(["/src/A.tsx"]);
  });

  it("stores a transform that left the file alone as that, and runs `always` files every time", async () => {
    const first = build("s", (id) => id.includes("Always"));
    expect(await first.transform("plain", "/src/P.ts")).toBeUndefined();
    await first.transform("x", "/src/Always.tsx");

    const second = build("s", (id) => id.includes("Always"));
    expect(await second.transform("plain", "/src/P.ts")).toBeUndefined();
    expect(await second.transform("x", "/src/Always.tsx")).toMatchObject({ code: "x/*run 1*/" });
    expect(second.runs).toEqual(["/src/Always.tsx"]);
  });

  it("runs the transform again when a stored result cannot be read", async () => {
    const first = build("s");
    await first.transform("a", "/src/A.tsx");
    const [folder] = NodeFS.readdirSync(directory);
    const [name] = NodeFS.readdirSync(NodePath.join(directory, folder!));
    NodeFS.writeFileSync(NodePath.join(directory, folder!, name!), '{"result":');

    const second = build("s");
    expect(await second.transform("a", "/src/A.tsx")).toMatchObject({ code: "a/*run 1*/" });
    expect(second.runs).toEqual(["/src/A.tsx"]);
  });

  it("runs the transform again when a stored file is not a stored result", async () => {
    const first = build("s");
    await first.transform("a", "/src/A.tsx");
    const [folder] = NodeFS.readdirSync(directory);
    const [name] = NodeFS.readdirSync(NodePath.join(directory, folder!));
    for (const text of ["null", "[]", '{"other":1}']) {
      NodeFS.writeFileSync(NodePath.join(directory, folder!, name!), text);
      const next = build("s");
      expect(await next.transform("a", "/src/A.tsx")).toMatchObject({ code: "a/*run 1*/" });
      expect(next.runs).toEqual(["/src/A.tsx"]);
    }
  });

  it("still calls the plugin's own buildEnd, in either form", () => {
    const calls: Array<unknown> = [];
    const asFunction = withTransformCache(
      { transform: () => undefined, buildEnd: (error?: unknown) => calls.push(["function", error]) },
      { directory, salt: "s" },
    );
    const asObject = withTransformCache(
      {
        transform: () => undefined,
        buildEnd: { handler: (error?: unknown) => calls.push(["object", error]) },
      },
      { directory, salt: "s" },
    );
    const failure = new Error("stopped");
    (asFunction.buildEnd as unknown as (error?: unknown) => void)();
    (asObject.buildEnd as unknown as (error?: unknown) => void)(failure);
    expect(calls).toEqual([
      ["function", undefined],
      ["object", failure],
    ]);
  });

  it("drops results the build did not ask for, unless the build failed", async () => {
    const first = build("s");
    await first.transform("a", "/src/A.tsx");
    await first.transform("b", "/src/B.tsx");
    first.end();

    const failed = build("s");
    await failed.transform("a", "/src/A.tsx");
    failed.end(new Error("stopped"));
    const kept = build("s");
    await kept.transform("b", "/src/B.tsx");
    expect(kept.runs).toEqual([]);
    kept.end();

    const last = build("s");
    await last.transform("a", "/src/A.tsx");
    await last.transform("b", "/src/B.tsx");
    expect(last.runs).toEqual(["/src/A.tsx"]);
  });
});

describe("transformCacheSalt", () => {
  it("changes with a file's text and with the extra values", () => {
    const file = NodePath.join(directory, "lock");
    NodeFS.writeFileSync(file, "one");
    const before = transformCacheSalt([file], ["v22"]);
    expect(transformCacheSalt([file], ["v22"])).toBe(before);
    expect(transformCacheSalt([file], ["v24"])).not.toBe(before);
    NodeFS.writeFileSync(file, "two");
    expect(transformCacheSalt([file], ["v22"])).not.toBe(before);
  });
});
