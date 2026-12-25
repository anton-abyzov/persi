import {
  SCREEN_SHARE_GRANT_IDLE_MS,
  type ScreenShareGrant,
  type ScreenShareLocalState,
} from "@specweave-studio/contracts";

const steps = {
  sharing: "Keep screen sharing on and Persi connected.",
  store: "Check that sharing settings can be read and saved.",
  recording: "Allow Screen Recording for Persi.",
  access: "Allow Persi in {permission}.",
  helper: "Check lock screen support in the installed app.",
  link: "Verify the link to {device}.",
  view: "Always allow viewing from {device}.",
  control: "Always allow control from {device}.",
  canUnlock: "Turn on Can unlock for {device}.",
  test: "Lock this Mac and test unlocking from {device}.",
  app: "Check for Persi app updates.",
  service: "Check for Persi service updates.",
  power: "Keep this Mac plugged in.",
  loginItem: "Check that Persi opens at sign-in.",
  clamshell: "Keep the lid open if this Mac has one.",
  autoLogout: "Check whether macOS logs you out after inactivity.",
  sleep: "Prevent automatic sleep on AC power.",
  fileVault: "Plan for local sign-in after a FileVault restart.",
  installs: "Check when macOS updates can restart this Mac.",
  lockDelay: "Require a password immediately after locking.",
} as const;
type Check = keyof typeof steps;
type Update = NonNullable<ScreenShareLocalState["away"]>["app"];
type Status = "pass" | "warn" | "fail" | "unknown";
type Row = {
  check: Check;
  step: (typeof steps)[Check];
  status: Status;
  time?: number;
  update?: Update["status"];
};

const verdict = (ok: boolean | undefined): Status =>
  ok === undefined ? "unknown" : ok ? "pass" : "fail";

export function awayCard(state: ScreenShareLocalState, grant: ScreenShareGrant, now: number) {
  const { away } = state;
  const rows: Row[] = [];
  const add = (check: Check, status: Status, details?: Pick<Row, "time" | "update">) =>
    rows.push({ check, step: steps[check], status, ...details });
  add("sharing", verdict(state.enabled && state.link === "attached"));
  add("store", verdict(state.storeHealthy && state.storeWritable));
  add("recording", verdict(state.screenRecording));
  add(
    "access",
    state.controlBlocked === null
      ? "pass"
      : state.controlBlocked === "accessibility"
        ? "fail"
        : "unknown",
  );
  add("helper", state.controlBlocked === "helper_missing" ? "fail" : verdict(away?.helper));
  add("link", verdict(away?.linked?.includes(grant.thumbprint)));

  const view = state.grants.find((g) => g.thumbprint === grant.thumbprint);
  const unlock = state.unlockGrants?.find((g) => g.thumbprint === grant.thumbprint);
  let until = Infinity;
  for (const [key, value] of [
    ["view", view],
    ["control", grant],
    ["canUnlock", unlock],
  ] as const) {
    const time = value && Date.parse(value.lastUsedAt) + SCREEN_SHARE_GRANT_IDLE_MS;
    if (!time || time <= now) add(key, "fail");
    else {
      until = Math.min(until, time);
      add(key, time - now < 7 * 86_400_000 ? "warn" : "pass", { time });
    }
  }

  // Audit records have a short ID, not the device key. Never credit an
  // ambiguous match, a prior grant, or another machine with the same label.
  const matches = (item: Pick<ScreenShareGrant, "machine" | "shortId">) =>
    grant.machine !== undefined &&
    item.machine?.environmentId === grant.machine.environmentId &&
    item.shortId === grant.shortId;
  const changed = Math.max(...[view, grant, unlock].map((g) => Date.parse(g?.grantedAt ?? "")));
  let last = 0;
  if (
    ![...state.grants, ...(state.controlGrants ?? [])].some(
      (g) => g.thumbprint !== grant.thumbprint && matches(g),
    )
  ) {
    for (const entry of state.audit.filter(matches)) {
      for (const event of entry.lock ?? []) {
        const at = Date.parse(event.at);
        if (event.event === "unlock_ok" && at > changed && at <= now) last = Math.max(last, at);
      }
    }
  }
  add("test", last ? "pass" : "fail", last ? { time: last } : {});
  const unverified = rows.find((row) => row.status === "unknown");
  for (const check of ["app", "service"] as const) {
    const status = away?.[check].status ?? "unknown";
    const since = away?.[check].since;
    add(
      check,
      status === "current"
        ? "pass"
        : status === "failed"
          ? "fail"
          : status === "unknown"
            ? "unknown"
            : "warn",
      { update: status, ...(since !== undefined && { time: since }) },
    );
  }
  for (const check of [
    "power",
    "sleep",
    "fileVault",
    "installs",
    "lockDelay",
    "loginItem",
    "clamshell",
    "autoLogout",
  ] as const)
    add(check, away?.[check] ?? "unknown");
  const failure = rows.find((row) => row.status === "fail");
  const restartRisk = away?.fileVault === "warn" && away.installs === "warn";
  const tone = failure ? "error" : unverified || restartRisk ? "warning" : "normal";
  return { rows, missing: failure ?? unverified, until, tone };
}
