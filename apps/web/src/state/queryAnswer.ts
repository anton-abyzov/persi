import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

/**
 * Whether two decoded answers say the same thing: equal plain values and times,
 * arrays by position, plain objects by their own keys. Anything else, such as a
 * Map or another class instance, is only the same as itself.
 */
export function sameJson(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null)
    return false;
  if (Array.isArray(left))
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameJson(value, right[index]))
    );
  if (DateTime.isDateTime(left)) return Equal.equals(left, right);
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
  );
}

function isRecord(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const answers = new WeakMap<object, Atom.Atom<unknown>>();

/**
 * A polled query's last answer, or null before the first one. Every read
 * publishes its result twice, once as it starts and once as it ends, so a
 * reader of the query renders twice for an answer that says nothing new. This
 * keeps the old answer object until the content changes; a failed read keeps it
 * too. Take the query itself to show that a read is running or has failed.
 */
export function answerAtom<A, E>(
  query: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
): Atom.Atom<A | null> {
  const kept = answers.get(query);
  if (kept !== undefined) return kept as Atom.Atom<A | null>;
  const answer = Atom.make((get) => Option.getOrNull(AsyncResult.value(get(query)))).pipe(
    Atom.withEquality<A | null>(sameJson),
  );
  answers.set(query, answer);
  return answer;
}
