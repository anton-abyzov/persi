import { expect, it, vi } from "vite-plus/test";
import { beginMachineAction, workKey } from "./machineAction";

it("locks before confirmation and across entry points, independently in reverse", () => {
  const key = workKey("one", "two");
  const first = beginMachineAction(key, "allow")!;
  expect(beginMachineAction(key, "join")).toBeNull();
  const other = beginMachineAction(workKey("two", "one"), "allow");
  expect(other).not.toBeNull();
  other?.finish();
  first.finish();
  const next = beginMachineAction(key, "join");
  expect(next).not.toBeNull();
  first.finish();
  expect(beginMachineAction(key, "allow")).toBeNull();
  next?.finish();
});

it("warns on silence without resubmitting or unlocking, and clears the timer on settlement", () => {
  vi.useFakeTimers();
  try {
    const warn = vi.fn();
    const key = workKey("three", "four");
    const action = beginMachineAction(key, "extend")!;
    vi.advanceTimersByTime(60_000);
    expect(warn).not.toHaveBeenCalled();
    action.watch(warn);
    vi.advanceTimersByTime(20_000);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("may still take effect"));
    expect(beginMachineAction(key, "allow")).toBeNull();
    action.finish();
    const retry = beginMachineAction(key, "allow")!;
    retry.watch(warn);
    retry.finish();
    vi.advanceTimersByTime(20_000);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
