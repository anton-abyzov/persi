import { useState } from "react";

import { useLatestRef } from "../hooks/useLatestRef";

type Handler = (...args: never[]) => unknown;

/**
 * Event handlers with one identity for the component's lifetime. Each returned
 * function calls the handler of the latest committed render, so a memoized child
 * that receives them does not render again only because its parent made new
 * closures. Use it only for functions called from events and effects, never during
 * render: a render-time caller would read the previous render's handler. The set of
 * keys is fixed at mount.
 */
export function useStableHandlers<T extends Record<string, Handler>>(handlers: T): T {
  const latest = useLatestRef(handlers);
  const [stable] = useState(() => {
    const result: Record<string, (...args: unknown[]) => unknown> = {};
    for (const key of Object.keys(handlers)) {
      result[key] = (...args) =>
        (latest.current[key] as unknown as (...args: unknown[]) => unknown)(...args);
    }
    return result as unknown as T;
  });
  return stable;
}
