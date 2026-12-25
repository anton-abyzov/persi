import { useRef } from "react";

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** Equal arrays or plain objects, compared one level deep by identity. */
export function sameShallow(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, index) => Object.is(item, b[index]));
  if (!isPlainRecord(a) || !isPlainRecord(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && Object.is(a[key], b[key]))
  );
}

/**
 * Equal plain data: primitives, arrays and plain objects, compared all the way down.
 * Anything else (a function, an element, a class instance) is equal only to itself.
 */
export function samePlainData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, index) => samePlainData(item, b[index]));
  if (!isPlainRecord(a) || !isPlainRecord(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && samePlainData(a[key], b[key]))
  );
}

/**
 * The value, or the one an earlier render returned when `same` holds for both, so a
 * memoized child does not render again for a rebuilt but equal value. The kept value
 * is equal by `same`, so a render React discards can only leave an equal value behind.
 */
export function useStableValue<T>(value: T, same: (a: T, b: T) => boolean): T {
  "use no memo";
  const held = useRef(value);
  // oxlint-disable-next-line react/refs -- a cache of an equal value, see above
  if (!same(held.current, value)) held.current = value;
  // oxlint-disable-next-line react/refs -- a cache of an equal value, see above
  return held.current;
}
