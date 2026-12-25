import { useCallback, useRef, useState } from "react";

/**
 * State for a value that is measured again and again, such as whether a list overflows. Its
 * setter ignores a value that is already set: React answers such a call from a component it
 * has just drawn by running the component once more.
 */
export function useQuietState<T>(initial: T): readonly [T, (next: T) => void] {
  const [value, setValue] = useState(() => initial);
  const latest = useRef(initial);
  const set = useCallback((next: T) => {
    if (Object.is(latest.current, next)) return;
    latest.current = next;
    setValue(() => next);
  }, []);
  return [value, set];
}
