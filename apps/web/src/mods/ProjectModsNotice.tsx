/**
 * Project mods as a person meets them: grouped by project in Settings > Mods,
 * and one quiet line above the composer of a thread whose project shares mods
 * that still wait for a review on this machine.
 *
 * The line never approves anything and never names a mod as trusted: it says
 * how many there are and opens Settings > Mods, where each is reviewed.
 */
import type { EnvironmentId, ModEntry, ModProjectOrigin } from "@specweave-studio/contracts";
import { useNavigate } from "@tanstack/react-router";
import { PuzzleIcon } from "lucide-react";
import { useMemo, useState } from "react";

import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { Button } from "../components/ui/button";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useModsList } from "./ModsHost";

/** The mods projects share, grouped by project in list order. */
export function projectModGroups(mods: ReadonlyArray<ModEntry>): ReadonlyArray<{
  readonly project: ModProjectOrigin;
  readonly mods: ReadonlyArray<ModEntry>;
}> {
  const groups = new Map<string, { project: ModProjectOrigin; mods: ModEntry[] }>();
  for (const mod of mods) {
    if (mod.project === undefined) continue;
    const group = groups.get(mod.project.id) ?? { project: mod.project, mods: [] };
    group.mods.push(mod);
    groups.set(mod.project.id, group);
  }
  return [...groups.values()];
}

/** The id of a project's group in Settings > Mods: letters, digits and dashes only. */
export const projectModsAnchor = (projectId: string): string =>
  `project-mods-${projectId.replace(/[^A-Za-z0-9]+/gu, "-")}`;

/**
 * What the notice says for one project: how many mods it shares and how many
 * of those wait for this person. Null when nothing waits, so an approved,
 * turned off or broken mod never asks for attention.
 */
export function projectModsNotice(
  mods: ReadonlyArray<ModEntry>,
  projectId: string,
): {
  readonly project: string;
  readonly total: number;
  readonly waiting: number;
  /** Names and contents that wait: a dismissal covers exactly these. */
  readonly key: string;
} | null {
  const own = mods.filter((mod) => mod.project?.id === projectId);
  const waiting = own.filter((mod) => mod.status === "pending" || mod.status === "changed");
  const first = waiting[0]?.project;
  if (first === undefined) return null;
  return {
    project: first.title,
    total: own.length,
    waiting: waiting.length,
    key: `${projectId}\n${waiting.map((mod) => `${mod.name}:${mod.sha256 ?? ""}`).join("\n")}`,
  };
}

const DISMISSED_KEY = "persi:project-mods-notice:dismissed";

function readDismissed(): ReadonlyArray<string> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function rememberDismissed(key: string): void {
  try {
    // The newest 50: a dismissal is a convenience, never a record of trust.
    const next = [...readDismissed().filter((entry) => entry !== key), key].slice(-50);
    window.localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
  } catch {
    // Private mode: the notice comes back on the next load.
  }
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * The notice for the open thread's project, as a composer notice. Shown on
 * the machine that runs this window's mods, while a project mod waits, until
 * dismissed; new or changed contents show it again.
 */
export function useProjectModsNotice(
  environmentId: EnvironmentId | null,
  projectId: string | null,
): ComposerBannerStackItem | null {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const own = environmentId !== null && environmentId === primaryEnvironmentId;
  const { data } = useModsList(own ? environmentId : null);
  const navigate = useNavigate();
  const [dismissed, setDismissed] = useState<ReadonlyArray<string>>(readDismissed);
  const notice = useMemo(
    () => (data === null || projectId === null ? null : projectModsNotice(data.mods, projectId)),
    [data, projectId],
  );
  return useMemo(() => {
    if (notice === null || projectId === null || dismissed.includes(notice.key)) return null;
    return {
      id: `project-mods:${projectId}`,
      variant: "info",
      priority: "notice",
      compact: true,
      icon: <PuzzleIcon />,
      title: `This project includes ${plural(notice.total, "mod")}`,
      description:
        notice.waiting === notice.total
          ? "None of them runs until you review and approve each one on this machine."
          : `${plural(notice.waiting, "mod")} wait${notice.waiting === 1 ? "s" : ""} for your review and stay${notice.waiting === 1 ? "s" : ""} off until you approve on this machine.`,
      actions: (
        <Button
          size="compact"
          variant="outline"
          data-project-mods-review=""
          onClick={() =>
            void navigate({ to: "/settings/mods", hash: projectModsAnchor(projectId) })
          }
        >
          Review in Settings
        </Button>
      ),
      dismissLabel: "Dismiss the project mods notice",
      onDismiss: () => {
        rememberDismissed(notice.key);
        setDismissed(readDismissed());
      },
    };
  }, [dismissed, navigate, notice, projectId]);
}
