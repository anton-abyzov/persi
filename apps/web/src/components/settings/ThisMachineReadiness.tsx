import { useState } from "react";
import { AuthFilesystemReadScope, type EnvironmentId } from "@specweave-studio/contracts";

import { useTx } from "../../i18n";
import { type ScopeAccessConnection, useEnvironmentScopeAccess } from "../../state/session";
import { MachineReadinessChecklist } from "./MachineReadinessChecklist";

/**
 * This machine's own readiness checklist, with its Privacy access row. Other
 * machines have it on their card; this one has no card. The checks run only
 * while it is open, and it is offered only where they can: over a live
 * connection that may read files here.
 */
export function ThisMachineReadiness({
  environmentId,
  environmentLabel,
  connection,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly connection: ScopeAccessConnection | null | undefined;
}) {
  const tx = useTx();
  const access = useEnvironmentScopeAccess(environmentId, AuthFilesystemReadScope, connection);
  const [open, setOpen] = useState(false);
  if (!connection || access !== "granted") return null;
  return (
    <details
      data-machine-here-readiness
      // Set from state, so a reconnect brings it back as it was left.
      open={open}
      className="rounded-xl border border-border/60 text-sm"
      onToggle={(event) => {
        // Folds inside the checklist toggle too; only this one counts.
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
    >
      <summary className="cursor-pointer rounded-xl px-4 py-2.5 text-sm text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring">
        <span className="ml-2">{open ? tx("Hide readiness") : tx("Check readiness")}</span>
      </summary>
      {open ? (
        <div className="border-t border-border/50 px-4 py-3">
          <MachineReadinessChecklist
            environmentId={environmentId}
            environmentLabel={environmentLabel}
          />
        </div>
      ) : null}
    </details>
  );
}
