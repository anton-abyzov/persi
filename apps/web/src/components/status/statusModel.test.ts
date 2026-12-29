import type {
  DesktopUpdateState,
  StatusService,
  StatusSnapshot,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  desktopUpdaterComponent,
  expirePersiServices,
  groupPastIncidents,
  groupStatusServices,
  persiServicesView,
  statusHeadline,
  withLocalComponents,
} from "./statusModel";

const service = (overrides: Partial<StatusService>): StatusService => ({
  id: "local-service",
  group: "app",
  name: "Local service",
  level: "operational",
  detail: "Persi 1.0.35",
  checkedAt: null,
  source: "This Mac",
  sourceUrl: null,
  dependents: [],
  components: [],
  days: [],
  uptimePercent: null,
  ...overrides,
});

describe("status model", () => {
  it("keeps the banner green when only a dependency has trouble, and names it", () => {
    const headline = statusHeadline([
      service({}),
      service({ id: "provider:claude", group: "dependencies", name: "Claude", level: "degraded" }),
    ]);
    expect(headline).toMatchObject({
      level: "degraded",
      title: "Persi is operational",
      description: "Claude reports issues.",
    });
  });

  it("counts the app's own trouble with each service's level", () => {
    const headline = statusHeadline([
      service({}),
      service({ id: "machine:m3", group: "machines", name: "M3", level: "major_outage" }),
    ]);
    expect(headline).toMatchObject({
      level: "major_outage",
      title: "1 service needs attention",
      description: "M3: Major outage",
    });
    expect(statusHeadline([service({ level: "unknown" }), service({ id: "b" })]).description).toBe(
      "1 service checked · 1 unknown",
    );
  });

  it("groups in a fixed order and skips empty groups", () => {
    const groups = groupStatusServices([
      service({ id: "github", group: "dependencies", name: "GitHub", level: "unknown" }),
      service({}),
    ]);
    expect(groups.map((group) => [group.id, group.level, group.unknown])).toEqual([
      ["app", "operational", 0],
      ["dependencies", "unknown", 1],
    ]);
  });

  const persi = (
    overrides: Partial<StatusService> = {},
    updates: Partial<StatusService["components"][number]> = {},
  ) =>
    service({
      id: "persi-services",
      group: "dependencies",
      name: "Persi services",
      detail: "All public checks passing.",
      components: [
        { id: "persi:connect", name: "Connect relay", level: "operational", detail: "Checked" },
        { id: "persi:signin", name: "Sign-in", level: "operational", detail: "Checked" },
        {
          id: "persi:updates",
          name: "Update feeds",
          level: "operational",
          detail: "Checked",
          ...updates,
        },
      ],
      ...overrides,
    });
  const labels = (entry: StatusService) =>
    persiServicesView([service({}), entry])!.rows.map((row) => [row.name, row.label]);

  it("lists Persi's public services under the overall state, outside the groups", () => {
    expect(labels(persi())).toEqual([
      ["Overall", "Operational"],
      ["Connect relay", "Operational"],
      ["Sign-in", "Operational"],
      ["Update feeds", "Operational"],
    ]);
    expect(groupStatusServices([service({}), persi()]).map((group) => group.id)).toEqual(["app"]);
    expect(persiServicesView([service({})])).toBeNull();
  });

  it("names a failing and an unchecked Persi service in the public page's words", () => {
    expect(labels(persi({ level: "major_outage" }, { level: "major_outage" }))).toEqual([
      ["Overall", "Outage"],
      ["Connect relay", "Operational"],
      ["Sign-in", "Operational"],
      ["Update feeds", "Outage"],
    ]);
    expect(labels(persi({}, { level: "unknown" })).at(-1)).toEqual(["Update feeds", "Not checked"]);
    expect(statusHeadline([service({}), persi({ level: "major_outage" })])).toMatchObject({
      title: "This machine is operational",
      description: "Persi services report issues.",
    });
  });

  it("shows a pending release as up with its own label", () => {
    const row = (detail: string) => persiServicesView([persi({}, { detail })])!.rows.at(-1);
    expect(row("Pending release: Windows files are not attached yet")).toMatchObject({
      level: "operational",
      label: "Pending release",
      detail: "Windows files are not attached yet",
    });
    expect(row("Pending release")).toMatchObject({ label: "Pending release", detail: null });
  });

  it("shows only the reason, and no rows, when the public page is unreadable or out of date", () => {
    for (const detail of ["Could not read Persi status", "Persi status is out of date"]) {
      expect(persiServicesView([persi({ level: "unknown", detail, components: [] })])).toEqual({
        rows: [],
        message: detail,
      });
    }
  });

  it("drops a kept snapshot's Persi status once its data has expired", () => {
    const staleAt = "2026-10-16T18:30:00.000Z";
    const kept = [service({}), persi({ level: "degraded", staleAt })];
    expect(expirePersiServices(kept, Date.parse(staleAt))).toEqual(kept);
    const expired = expirePersiServices(kept, Date.parse(staleAt) + 1);
    expect(expired[0]).toEqual(kept[0]);
    expect(persiServicesView(expired)).toEqual({
      rows: [],
      message: "Persi status is out of date",
    });
    expect(statusHeadline(expired).title).toBe("All systems operational");
    // An expiry that cannot be read is treated as passed.
    expect(
      persiServicesView(expirePersiServices([persi({ staleAt: "soon" })], Date.parse(staleAt))),
    ).toEqual({ rows: [], message: "Persi status is out of date" });
    // An older host sends no expiry.
    expect(expirePersiServices([persi()], Date.parse(staleAt))).toEqual([persi()]);
  });

  it("folds the desktop updater into Updates", () => {
    const snapshot: StatusSnapshot = {
      generatedAt: "2026-10-16T18:30:00.000Z",
      level: "operational",
      checkedAt: "2026-10-16T18:28:00.000Z",
      checking: false,
      services: [service({ id: "updates", name: "Updates" })],
      incidents: [],
    };
    const failing = desktopUpdaterComponent({
      enabled: true,
      status: "error",
      message: "Could not download the update.",
      errorContext: "download",
      currentVersion: "1.0.35",
    } as DesktopUpdateState);
    const merged = withLocalComponents(snapshot, failing);
    expect(merged.services[0]).toMatchObject({
      level: "degraded",
      detail: "Desktop updater: Could not download the update.",
    });
    expect(merged.level).toBe("degraded");
    expect(withLocalComponents(snapshot, null)).toBe(snapshot);
  });

  it("groups resolved incidents by day and folds repeats of one title into a count", () => {
    const incident = (id: string, title: string, startedAt: string, resolvedAt: string | null) => ({
      id,
      serviceId: "local-service",
      title,
      level: "degraded" as const,
      stage: resolvedAt === null ? ("identified" as const) : ("resolved" as const),
      origin: "local" as const,
      startedAt,
      updatedAt: resolvedAt ?? startedAt,
      resolvedAt,
      url: null,
    });
    const days = groupPastIncidents([
      incident("a", "RPC failures", "2026-10-30T10:00:00", "2026-10-30T10:20:00"),
      incident("b", "RPC failures", "2026-10-30T14:00:00", "2026-10-30T14:10:00"),
      incident("c", "Slow database", "2026-10-30T15:00:00", "2026-10-30T15:30:00"),
      incident("d", "RPC failures", "2026-10-29T09:00:00", "2026-10-29T09:15:00"),
      incident("e", "Still open", "2026-10-30T16:00:00", null),
    ]);
    expect(days.map((day) => day.date)).toEqual(["2026-10-30", "2026-10-29"]);
    expect(days[0]!.entries.map((entry) => [entry.title, entry.count])).toEqual([
      ["Slow database", 1],
      ["RPC failures", 2],
    ]);
    expect(days[0]!.entries[1]!.firstStartedAt).toBe("2026-10-30T10:00:00");
  });
});
