// A thread's page when it has no conversation to show. Query:
//   ?state=<name>   one of STATES below
//   ?theme=light|dark
import type { EnvironmentId } from "@specweave-studio/contracts";
import type { ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { ThreadRouteProblem } from "../../src/components/ThreadRouteProblem";
import "./fixture.css";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
window.fixtureRetries = 0;
declare global {
  interface Window {
    fixtureRetries: number;
  }
}

type Props = ComponentProps<typeof ThreadRouteProblem>;
const id = (value: string) => value as EnvironmentId;
const STATES: Record<string, Pick<Props, "state" | "deleted" | "lookup">> = {
  // Its machine and every other connected one answered that they do not have it.
  missing: {
    state: "missing",
    deleted: false,
    lookup: { kind: "missing", asked: [id("desk"), id("air")], unasked: [] },
  },
  // One machine could not be asked, so the thread may be there.
  "missing-unasked": {
    state: "missing",
    deleted: false,
    lookup: { kind: "missing", asked: [id("desk")], unasked: [id("mini")] },
  },
  // Its machine gave no answer: never reported as missing.
  unchecked: {
    state: "missing",
    deleted: false,
    lookup: { kind: "unavailable", unasked: [] },
  },
  deleted: { state: "missing", deleted: true, lookup: { kind: "deleted" } },
  offline: { state: "missing", deleted: false, lookup: { kind: "unavailable", unasked: [] } },
  asking: { state: "loading", deleted: false, lookup: { kind: "pending" } },
};

createRoot(document.getElementById("root")!).render(
  <ThreadRouteProblem
    environmentId={id("here")}
    {...(STATES[params.get("state") ?? "missing"] ?? STATES.missing!)}
    onRetry={() => {
      window.fixtureRetries += 1;
    }}
  />,
);
