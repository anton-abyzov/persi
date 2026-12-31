/** What an agent's `sheet_write` input means for a sheet that is open. */
import type { SheetDocument } from "@specweave-studio/shared/officeSheet";

/**
 * A merge that gives a tab's charts replaces the list. Charts the sheet holds
 * that the list does not name are put back in front of it: used when the
 * writer read an earlier sheet and could not have meant to remove them.
 */
export function keepUnseenCharts(current: SheetDocument, merged: unknown): unknown {
  const tabs = (merged as { tabs?: unknown } | null)?.tabs;
  if (!Array.isArray(tabs)) return merged;
  return {
    ...(merged as object),
    tabs: tabs.map((tab: { name?: unknown; charts?: unknown } | null) => {
      const name = typeof tab?.name === "string" ? tab.name.trim().toLowerCase() : null;
      const held = current.tabs.find((entry) => entry.name.trim().toLowerCase() === name);
      const charts = tab?.charts;
      if (held?.charts === undefined || !Array.isArray(charts) || charts === held.charts) {
        return tab;
      }
      const named = new Set(charts.map((chart: { id?: unknown } | null) => chart?.id));
      const unseen = held.charts.filter((chart) => !named.has(chart.id));
      return unseen.length === 0 ? tab : { ...tab, charts: [...unseen, ...charts] };
    }),
  };
}

/** The cell an agent's input writes first, for where its flag shows. */
export function firstWritten(
  input: unknown,
): { readonly tab: string; readonly cell: string } | null {
  const tabs = (input as { tabs?: unknown } | null)?.tabs;
  if (!Array.isArray(tabs)) return null;
  for (const tab of tabs) {
    const name = (tab as { name?: unknown } | null)?.name;
    const cells = (tab as { cells?: unknown } | null)?.cells;
    if (typeof name !== "string" || typeof cells !== "object" || cells === null) continue;
    const cell = Object.keys(cells)[0];
    if (cell !== undefined) return { tab: name, cell: cell.toUpperCase() };
  }
  return null;
}
