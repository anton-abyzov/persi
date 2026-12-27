import { RegistryContext } from "@effect/atom-react";
import {
  type AtomCommand,
  type AtomCommandOptions,
  type AtomCommandResult,
  runAtomCommand,
} from "@specweave-studio/client-runtime/state/runtime";
import { useCallback, useContext } from "react";

export function useAtomCommand<A, E, W>(
  command: AtomCommand<W, A, E>,
  options?: string | AtomCommandOptions,
): (value: W) => Promise<AtomCommandResult<A, E>> {
  const registry = useContext(RegistryContext);
  const label = typeof options === "string" ? options : (options?.label ?? command.label);
  const reportFailure = typeof options === "string" ? true : (options?.reportFailure ?? true);
  const reportDefect = typeof options === "string" ? true : (options?.reportDefect ?? true);

  return useCallback(
    (value: W) => runAtomCommand(registry, command, value, { label, reportFailure, reportDefect }),
    [command, label, registry, reportDefect, reportFailure],
  );
}

/**
 * Like `useAtomCommand`, with a signal per call: aborting it interrupts the
 * RPC, which tells the server to stop (a model call, for example).
 */
export function useAbortableAtomCommand<A, E, W>(
  command: AtomCommand<W, A, E>,
  options?: AtomCommandOptions,
): (value: W, signal?: AbortSignal) => Promise<AtomCommandResult<A, E>> {
  const registry = useContext(RegistryContext);
  const label = options?.label ?? command.label;
  const reportFailure = options?.reportFailure ?? true;
  const reportDefect = options?.reportDefect ?? true;

  return useCallback(
    (value: W, signal?: AbortSignal) =>
      runAtomCommand(registry, command, value, {
        label,
        reportFailure,
        reportDefect,
        ...(signal ? { signal } : {}),
      }),
    [command, label, registry, reportDefect, reportFailure],
  );
}
