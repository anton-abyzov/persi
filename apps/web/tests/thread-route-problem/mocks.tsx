// Stand-ins for the router and the live machine readers of a thread's page.
// ?state=offline marks the route's machine unreachable; every other state has it connected.
import type { ReactNode } from "react";

const state = new URLSearchParams(location.search).get("state") ?? "missing";
const MACHINES = [
  { environmentId: "here", label: "Studio Mac" },
  { environmentId: "desk", label: "Desk Mac" },
  { environmentId: "air", label: "Air" },
  { environmentId: "mini", label: "Mini" },
].map((machine) => ({ ...machine, connection: { phase: "connected" } }));
const UNREACHABLE = new Set(state === "offline" ? ["here"] : []);

export const isElectron = false;
export const Link = (props: { readonly to: string; readonly children?: ReactNode }) => (
  <a href={props.to} onClick={(event) => event.preventDefault()}>
    {props.children}
  </a>
);
export const useEnvironments = () => ({ environments: MACHINES });
export const useUnreachableHosts = () => UNREACHABLE;
export const useEnvironmentShellLive = () => true;
export const useMachineNicknames = () => (id: string, label?: string | null) => label ?? id;
export const WorkspacePageHeader = (props: { readonly children?: ReactNode }) => (
  <header className="border-b px-6 py-3 text-sm font-medium">{props.children}</header>
);
