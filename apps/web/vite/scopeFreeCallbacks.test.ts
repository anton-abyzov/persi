// @effect-diagnostics nodeBuiltinImport:off - the memory test asks V8 for a garbage collection.
import * as NodeModule from "node:module";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";

import babel from "@rolldown/plugin-babel";
import { reactCompilerPreset } from "@vitejs/plugin-react";
import { act, createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { build } from "vite-plus";
import { describe, expect, it, vi } from "vite-plus/test";

import { scopeFreeCallbacksPreset } from "./scopeFreeCallbacks";

// `Answer` calls the callbacks after the render that made them, as React and the browser do.
const source = `
import { useCallback, useMemo } from "react";
import { early } from "early";

const Answer = ({ of }) => of();

function useActions(show, second) {
  const open = useCallback(() => show(), [show]);
  const close = useCallback(() => second, [second]);
  return { open, close };
}

export function Page({ first, second, rows }) {
  const show = useCallback(() => first, [first]);
  const { open, close } = useActions(show, second);
  return <Answer of={() => [open(), close(), rows.length].join()} />;
}

export function MemoPage({ first, second, rows }) {
  const show = useMemo(() => () => first, [first]);
  const tell = useMemo(() => () => second, [second]);
  return <Answer of={() => [show(), tell(), rows.length].join()} />;
}

export function RenderedEarly({ id }) {
  const ask = useCallback(() => id, [id]);
  const next = useCallback(() => id + 1, [id]);
  return [ask(), next()].join();
}

export const RenderedInCycle = () => early;

export function NamesItself() {
  const count = useCallback((from) => (from > 0 ? count(from - 1) : "stopped"), []);
  return <Answer of={() => count(2)} />;
}

export function AssignedLater() {
  let label = "loading";
  const read = useCallback(() => label, []);
  label = "ready";
  return <Answer of={() => read()} />;
}

export function AssignedInCallback() {
  let taken: number | undefined = 0;
  const take = useCallback(() => { taken!++; }, []);
  const count = useCallback(() => taken, []);
  return <Answer of={() => (take(), take(), count())} />;
}

export function AssignedInPattern() {
  let last: string | undefined = "none";
  const keep = useCallback((id) => { [last!] = [id]; }, []);
  const read = useCallback(() => last, []);
  return <Answer of={() => (keep("a"), read())} />;
}

export function NamedLikeProperty({ early = "a", kit = "b" }) {
  const read = useCallback(() => early + kit, [early, kit]);
  const pick = useCallback(() => {
    const box = {};
    let picked;
    ({ early: picked } = { early: read() });
    [box.kit] = [picked];
    return box.kit;
  }, [read]);
  return <Answer of={pick} />;
}

export function MadeInPattern() {
  let read;
  ({ read = useCallback(() => early, []) } = {});
  return <Answer of={() => read()} />;
}

export function AssignedInLoop() {
  let last = "";
  const reads = [];
  for (const id of ["a", "b"]) {
    last = id;
    reads.push(() => last);
  }
  return <Answer of={() => reads.map((read) => read()).join()} />;
}

export function CalledAbove({ name = "set" }) {
  const read = useLabel();
  const label = name + ".";
  return <Answer of={read} />;

  function useLabel() {
    const loud = useCallback(() => label + "!", []);
    return useCallback(() => label + loud(), [loud]);
  }
}

function useCount() {
  "use no memo"; // The compiler itself moves the first one, which then counts nothing.
  const count = useCallback(() => arguments.length, []);
  return useCallback(() => count() + 1, [count]);
}

export const NamesArguments = () => <Answer of={useCount("a", "b")} />;

export function NamedInDefault({ self = useCallback(() => typeof self, []) }) {
  const read = useCallback(() => self(), [self]);
  return <Answer of={read} />;
}

export function NamedInClass() {
  class Box {
    #content = "kept";
    readers = [useCallback((box) => box.#content, []), useCallback(() => this.#content, [])];
  }
  const box = new Box();
  return <Answer of={() => box.readers.map((read) => read(box)).join()} />;
}

export function NamedInCase({ kind = "b" }) {
  switch (kind) {
    case "a":
      const label = kind + "!";
    default:
      const named = useCallback(() => label, []);
      const read = useCallback(() => (kind === "a" ? named() : kind), [kind, named]);
      return <Answer of={read} />;
  }
}

const kit = {
  Row: ({ id, children }) => <p id={id}>{children}</p>,
  Title: ({ children }) => <b>{children}</b>,
};

export function NamedInMarkup({ ui = kit, id = "a1" }) {
  const Title = ui.Title;
  const title = useCallback((text = id) => <Title>{text}</Title>, [Title, id]);
  const row = useCallback(() => <ui.Row {...{ id }}>{title()}</ui.Row>, [ui, id, title]);
  return <Answer of={() => row()} />;
}

const listeners = new Set();

function Listener() {
  "use no memo"; // The compiler itself makes one function for all of a callback that names nothing.
  const listen = useCallback(() => {}, []);
  return <Answer of={() => void listeners.add(listen)} />;
}

export function MountedTwice() {
  return <><Listener /><Listener /><Answer of={() => listeners.size} /></>;
}
`;

const modules: Record<string, string> = {
  fixture: source,
  // Imported by the module whose component it renders, so it runs before any code of that.
  early: `
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RenderedEarly } from "fixture";

export const early = renderToStaticMarkup(createElement(RenderedEarly, { id: 1 }));
`,
};

const compiler = reactCompilerPreset();
const step = scopeFreeCallbacksPreset();

/** Builds the components above as the app is built, minified, and loads the result. */
async function load(presets: NonNullable<Parameters<typeof babel>[0]["presets"]>) {
  const output = await build({
    configFile: false,
    logLevel: "warn",
    plugins: [
      {
        name: "fixture",
        enforce: "pre",
        resolveId: (id) => (id in modules ? `/${id}.tsx` : null),
        load: (id) => modules[id.slice(1, -".tsx".length)],
      },
      babel({ presets }),
    ],
    build: {
      write: false,
      minify: true,
      rollupOptions: {
        input: "fixture",
        external: /^react/,
        preserveEntrySignatures: "strict",
        output: { format: "cjs" },
      },
    },
  });
  const components: Record<string, FunctionComponent<Record<string, unknown>>> = {};
  const [bundle] = [output].flat();
  if (!bundle || !("output" in bundle)) throw new Error("The build gave no output.");
  new Function("require", "exports", bundle.output[0].code)(
    NodeModule.createRequire(import.meta.url),
    components,
  );
  return components;
}

NodeV8.setFlagsFromString("--expose_gc");
const collectGarbage: () => void = NodeVM.runInNewContext("gc");

/** Renders a page 200 times, with `first` and `second` changing in turns, and counts what stays. */
async function rendersInMemory(page: FunctionComponent<Record<string, unknown>>) {
  const renders: Array<WeakRef<object>> = [];
  let root!: ReactTestRenderer;
  act(() => void (root = create(createElement("p"))));
  for (let i = 0; i < 200; i++) {
    const rows = [i];
    renders.push(new WeakRef(rows));
    act(() => root.update(createElement(page, { first: i >> 1, second: (i + 1) >> 1, rows })));
  }
  // An object with a new WeakRef lives on until the current turn ends.
  await NodeTimersPromises.setImmediate();
  collectGarbage();
  const inMemory = renders.filter((rows) => rows.deref() !== undefined).length;
  act(() => root.unmount());
  return inMemory;
}

describe.each([
  ["as written", []],
  ["compiled", [compiler]],
])("callbacks of components %s", (_, presets) => {
  it("see the variables they saw before", async () => {
    const { Page: _page, MemoPage: _memoPage, ...components } = await load([...presets, step]);
    const answers = Object.entries(components).map(([name, component]) => [
      name,
      renderToStaticMarkup(createElement(component, name === "RenderedEarly" ? { id: 2 } : {})),
    ]);
    expect(Object.fromEntries(answers)).toEqual({
      RenderedEarly: "2,3",
      RenderedInCycle: "1,2",
      NamesItself: "stopped",
      AssignedLater: "ready",
      AssignedInCallback: "2",
      AssignedInPattern: "a",
      NamedLikeProperty: "ab",
      MadeInPattern: "1,2",
      AssignedInLoop: "b,b",
      CalledAbove: "set.set.!",
      NamesArguments: "3",
      NamedInDefault: "function",
      NamedInClass: "kept,kept",
      NamedInCase: "b",
      NamedInMarkup: '<p id="a1"><b>a1</b></p>',
      MountedTwice: "2",
    });
  });

  it("do not keep old renders in memory", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const [before, after] = await Promise.all([load(presets), load([...presets, step])]);
    for (const page of ["Page", "MemoPage"]) {
      expect(await rendersInMemory(before[page]!)).toBeGreaterThan(100);
      expect(await rendersInMemory(after[page]!)).toBeLessThan(6);
    }
  });
});
