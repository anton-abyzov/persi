// Stand-ins for the router and the desktop shell. The readiness views are the
// app's own; a pane click is recorded instead of opening System Settings.
import type { ReactNode } from "react";

declare global {
  interface Window {
    fixtureCalls: unknown[];
  }
}

export function readLocalApi() {
  return {
    shell: {
      openSystemSettings: async (pane: unknown) => {
        window.fixtureCalls.push(["openSystemSettings", pane]);
      },
    },
  };
}

export function Link(props: {
  readonly to: string;
  readonly search?: Record<string, string>;
  readonly hash?: string;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  const query = props.search ? `?${new URLSearchParams(props.search).toString()}` : "";
  return (
    <a
      href={`${props.to}${query}${props.hash ? `#${props.hash}` : ""}`}
      className={props.className}
      onClick={(event) => event.preventDefault()}
    >
      {props.children}
    </a>
  );
}
