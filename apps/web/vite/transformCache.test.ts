// @effect-diagnostics nodeBuiltinImport:off -- The cache under test stores files with node:fs and runs the CLI with node:child_process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { webTransformCacheSalt, withTransformCache } from "./transformCache";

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
  const end = (error?: Error) =>
    (plugin as unknown as { buildEnd: (error?: Error) => void }).buildEnd(error);
  return { plugin, runs, transform, end };
};

/** Creates a minimal synthetic repo layout matching the files `webTransformCacheSalt` reads. */
const createSaltFixture = (root: string, pkg: Record<string, unknown>) => {
  const webDir = NodePath.join(root, "apps/web");
  const viteDir = NodePath.join(webDir, "vite");
  NodeFS.mkdirSync(viteDir, { recursive: true });
  const lockfile = NodePath.join(root, "pnpm-lock.yaml");
  NodeFS.writeFileSync(lockfile, "lockfileVersion: '9.0'\n");
  NodeFS.writeFileSync(NodePath.join(webDir, "package.json"), JSON.stringify(pkg, null, 2));
  NodeFS.writeFileSync(NodePath.join(webDir, "vite.config.ts"), "export default {};\n");
  NodeFS.writeFileSync(NodePath.join(viteDir, "compiledComponents.ts"), "export const C = {};\n");
  NodeFS.writeFileSync(NodePath.join(viteDir, "scopeFreeCallbacks.ts"), "export const s = 1;\n");
  NodeFS.writeFileSync(NodePath.join(viteDir, "transformCache.ts"), "export const t = 1;\n");
  return { webDir, lockfile };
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
      {
        transform: () => undefined,
        buildEnd: (error?: unknown) => calls.push(["function", error]),
      },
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

describe("webTransformCacheSalt", () => {
  it("keeps the salt when only package.json version changes, and alters it on dependency, config or runtime changes", () => {
    const basePkg = {
      name: "@specweave-studio/web",
      version: "1.3.36",
      dependencies: { react: "19.2.6" },
      devDependencies: { "babel-plugin-react-compiler": "1.0.0" },
    };
    const { webDir, lockfile } = createSaltFixture(directory, basePkg);
    const opts = {
      webDir,
      lockfile,
      nodeVersion: "v22.20.0",
      command: "build",
      mode: "production",
      nodeEnv: "production",
      babelEnv: "",
    };

    const before = webTransformCacheSalt(opts);
    expect(webTransformCacheSalt(opts)).toBe(before);

    // Release version bump alone must keep the exact same salt.
    NodeFS.writeFileSync(
      NodePath.join(webDir, "package.json"),
      JSON.stringify({ ...basePkg, version: "1.3.37" }, null, 2),
    );
    expect(webTransformCacheSalt(opts)).toBe(before);

    // A dependency change in package.json alters the salt.
    NodeFS.writeFileSync(
      NodePath.join(webDir, "package.json"),
      JSON.stringify(
        {
          ...basePkg,
          version: "1.3.37",
          devDependencies: { "babel-plugin-react-compiler": "1.0.1" },
        },
        null,
        2,
      ),
    );
    expect(webTransformCacheSalt(opts)).not.toBe(before);
    NodeFS.writeFileSync(NodePath.join(webDir, "package.json"), JSON.stringify(basePkg, null, 2));
    expect(webTransformCacheSalt(opts)).toBe(before);

    // Every other hashed file alters the salt when its content changes.
    const hashedFiles = [
      lockfile,
      NodePath.join(webDir, "vite.config.ts"),
      NodePath.join(webDir, "vite/compiledComponents.ts"),
      NodePath.join(webDir, "vite/scopeFreeCallbacks.ts"),
      NodePath.join(webDir, "vite/transformCache.ts"),
    ];
    for (const filePath of hashedFiles) {
      const original = NodeFS.readFileSync(filePath, "utf8");
      NodeFS.writeFileSync(filePath, `${original}\n// changed\n`);
      expect(webTransformCacheSalt(opts)).not.toBe(before);
      NodeFS.writeFileSync(filePath, original);
      expect(webTransformCacheSalt(opts)).toBe(before);
    }

    // Every runtime/build option alters the salt.
    const optionMutations = [
      { nodeVersion: "v22.24.0" },
      { command: "serve" },
      { mode: "development" },
      { nodeEnv: "development" },
      { babelEnv: "test" },
    ];
    for (const override of optionMutations) {
      expect(webTransformCacheSalt({ ...opts, ...override })).not.toBe(before);
    }
  });

  it("matches across different checkout paths with identical contents", () => {
    const pkg = {
      name: "@specweave-studio/web",
      version: "1.3.36",
      dependencies: { react: "19.2.6" },
    };
    const first = createSaltFixture(NodePath.join(directory, "checkout-a"), pkg);
    const second = createSaltFixture(NodePath.join(directory, "checkout-b"), {
      ...pkg,
      version: "1.3.40",
    });
    expect(webTransformCacheSalt({ ...first, nodeVersion: "v22.20.0" })).toBe(
      webTransformCacheSalt({ ...second, nodeVersion: "v22.20.0" }),
    );
  });

  it("prints the same salt from the --print-key CLI as webTransformCacheSalt()", () => {
    const scriptPath = NodeURL.fileURLToPath(new URL("./transformCache.ts", import.meta.url));
    const printed = NodeChildProcess.execFileSync(process.execPath, [scriptPath, "--print-key"], {
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "", BABEL_ENV: "" },
    }).trim();
    expect(printed).toMatch(/^[0-9a-f]{64}$/);
    expect(
      webTransformCacheSalt({
        command: "build",
        mode: "production",
        nodeEnv: "production",
        babelEnv: "",
      }),
    ).toBe(printed);
  });
});
