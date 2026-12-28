import type { EnvironmentId } from "@specweave-studio/contracts";
import { useId, useRef, useState } from "react";
import { useTx } from "../../i18n";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Switch } from "../ui/switch";
import { unwrap } from "./sharingModel";

/** The machine's own words for refusing the change, such as "Only a person…". */
function refusalOf(error: unknown) {
  return error &&
    typeof error === "object" &&
    "refusal" in error &&
    typeof error.refusal === "string"
    ? error.refusal
    : "";
}

// The one switch for Web links: in Sharing settings and in a link form opened while it is off.
// The machine accepts the change only from a person and records it.
export function WebLinksSetting({
  environmentId,
  enabled,
  disabled,
}: {
  environmentId: EnvironmentId;
  enabled: boolean;
  disabled: boolean;
}) {
  const tx = useTx();
  const description = useId();
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false),
    [failed, setFailed] = useState<string | null>(null);
  const busy = useRef(false);
  async function toggle(value: boolean) {
    if (disabled || busy.current || value === enabled) return;
    busy.current = true;
    setSaving(true);
    setFailed(null);
    try {
      const saved = unwrap(
        await update({ environmentId, input: { patch: { shareWebLinks: value } } }),
      );
      if (saved.shareWebLinks !== value) setFailed("");
    } catch (error) {
      setFailed(refusalOf(error));
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }
  return (
    <div className="flex items-center justify-between gap-6 rounded-xl border bg-card p-4 text-sm">
      <div className="space-y-1">
        <h3 className="font-medium">{tx("Web links")}</h3>
        <p id={description} className="text-muted-foreground">
          {tx("Share bundles through Connect. Turning this off stops all links on this machine.")}
        </p>
        {failed !== null && (
          <p role="alert" className="text-destructive-foreground">
            {tx("Could not save Web links.")}
            {failed && <> {failed}</>}
          </p>
        )}
      </div>
      <Switch
        aria-label={tx("Web links")}
        aria-describedby={description}
        checked={enabled}
        disabled={disabled || saving}
        onCheckedChange={(v) => void toggle(v)}
      />
    </div>
  );
}
