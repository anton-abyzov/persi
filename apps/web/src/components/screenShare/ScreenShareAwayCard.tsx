import {
  type ScreenShareGrant,
  type ScreenShareLocalState,
  screenShareControlListName,
} from "@specweave-studio/contracts";
import { useLocale, useT, useTx } from "../../i18n";
import { deviceNameText } from "../devices/DeviceName";
import { Badge } from "../ui/badge";
import { awayCard } from "./screenShareAwayCard.logic";

const updates = {
  current: "Up to date",
  held: "Held",
  failed: "Failed",
  waiting: "Waiting for quiet",
  unknown: "Unknown",
} as const;
const grades = {
  pass: ["success", "Pass"],
  warn: ["warning", "Review"],
  unknown: ["warning", "Unknown"],
  fail: ["error", "Failed"],
} as const;

export function ScreenShareAwayCard({
  state,
  grant,
  machine,
}: {
  state: ScreenShareLocalState;
  grant: ScreenShareGrant;
  /** This computer's name, for a Linux computer's steps; a Mac says "this Mac". */
  machine?: string | undefined;
}) {
  const t = useT();
  const tx = useTx();
  const locale = useLocale();
  const { rows, missing, until, tone } = awayCard(state, grant, Date.now());
  const device = deviceNameText(grant.label, grant.machine);
  const args = { device, permission: tx(screenShareControlListName(state.controlList)) };
  const linux = state.platform === "linux";
  const place = (step: string) =>
    !linux
      ? t("On this Mac: {step}", { step })
      : machine
        ? t("On {machine}: {step}", { machine, step })
        : t("On this computer: {step}", { step });
  const date = (ms: number) =>
    new Date(ms).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });

  return (
    <details className="px-3 py-3 sm:px-4" data-away-readiness="">
      <summary className="cursor-pointer text-sm font-medium">
        {t("Ready while away")} · {device}{" "}
        <span className="font-mono text-xs text-muted-foreground">{grant.shortId}</span>
        <span
          className={
            tone === "error"
              ? "block text-error-foreground"
              : tone === "warning"
                ? "block text-warning-foreground"
                : "block text-foreground"
          }
        >
          {missing
            ? linux
              ? place(t(missing.step, args))
              : t(missing.step, args)
            : t("Remote unlock from {device} works until {date}", { device, date: date(until) })}
        </span>
      </summary>
      <ul className="mt-2 divide-y divide-border">
        {rows.map((row) => {
          const [variant, label] = grades[row.status];
          return (
            <li key={row.check} className="flex items-start justify-between gap-3 py-2 text-xs">
              <div className="min-w-0 break-words">
                {place(t(row.step, args))}
                <div className="text-muted-foreground">
                  {row.version && t("Version {version}", { version: row.version })}{" "}
                  {row.update && row.update !== "unknown" && t(updates[row.update])}{" "}
                  {row.time !== undefined &&
                    t(
                      row.update
                        ? "Since {date}"
                        : row.check === "test" || row.check === "linuxTest"
                          ? "Last unlocked {date}"
                          : "Until {date}",
                      { date: date(row.time) },
                    )}
                </div>
              </div>
              <Badge variant={variant}>{t(label)}</Badge>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
