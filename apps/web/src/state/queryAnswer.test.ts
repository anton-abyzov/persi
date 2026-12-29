import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { answerAtom, sameJson } from "./queryAnswer";

it("announces a polled answer only when its content changes", () => {
  const query = Atom.make<AsyncResult.AsyncResult<{ workers: { id: string }[] }, string>>(
    AsyncResult.initial(true),
  );
  const registry = AtomRegistry.make();
  const seen: unknown[] = [];
  registry.subscribe(answerAtom(query), (answer) => seen.push(answer), { immediate: true });
  const poll = (ids: string[]) => {
    registry.set(query, AsyncResult.waiting(registry.get(query)));
    registry.set(query, AsyncResult.success({ workers: ids.map((id) => ({ id })) }));
  };

  poll(["a"]);
  poll(["a"]);
  expect(seen).toEqual([null, { workers: [{ id: "a" }] }]);
  poll(["a", "b"]);
  expect(seen).toHaveLength(3);
  // The last answer stays while a read fails.
  registry.set(
    query,
    AsyncResult.failWithPrevious("offline", { previous: Option.some(registry.get(query)) }),
  );
  expect(seen).toHaveLength(3);
});

it("treats only plain values, times, arrays and objects as comparable", () => {
  expect(sameJson({ a: [1, { b: null }] }, { a: [1, { b: null }] })).toBe(true);
  expect(sameJson({ a: undefined }, { b: undefined })).toBe(false);
  expect(sameJson([1], { 0: 1 })).toBe(false);
  const at = (time: number) => ({ at: DateTime.makeUnsafe(time) });
  expect(sameJson(at(1), at(1))).toBe(true);
  expect(sameJson(at(1), at(2))).toBe(false);
  expect(sameJson(new Map([["a", 1]]), new Map([["a", 2]]))).toBe(false);
});
