/**
 * 2101: what decides whether a Linux computer can be left alone: its power, sleep, network, start
 * and disk settings, as this user may read them.
 *
 * Every read is local, without `sudo` or a dialog, and changes nothing. A value that cannot be read
 * says `unknown`, never `pass`. The rows describe the systems the .deb is for: Debian, Ubuntu and
 * those built on them.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Local read-only probes, outside Effect.
import * as NodeFSP from "node:fs/promises";

import type { ScreenShareAwayReadiness } from "@specweave-studio/contracts";

type Check = ScreenShareAwayReadiness["power"];
export type LinuxAwayRows = Pick<
  ScreenShareAwayReadiness,
  "power" | "sleep" | "clamshell" | "restart" | "linux"
>;

export interface LinuxAwayIo {
  /** What the command printed. Rejects when it failed or took too long. */
  readonly run: (file: string, args: string[]) => Promise<string>;
  /** The file's text; null when there is none. Rejects when it cannot be read. */
  readonly text: (path: string) => Promise<string | null>;
  /** The names in a folder; null when there is none. Rejects when it cannot be read. */
  readonly names: (path: string) => Promise<ReadonlyArray<string> | null>;
  readonly desktop: string | undefined;
  readonly uid: number | undefined;
}

const missing = (error: unknown): null => {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
  throw error;
};

export const linuxAwayIo = (run: LinuxAwayIo["run"]): LinuxAwayIo => ({
  run,
  text: (path) => NodeFSP.readFile(path, "utf8").catch(missing),
  names: (path) => NodeFSP.readdir(path).catch(missing),
  desktop: process.env.XDG_CURRENT_DESKTOP,
  uid: process.getuid?.(),
});

const SCREEN_SERVICE = "persi-screen-host.service";
/** The background service, a unit of the user's own service manager. */
const BACKGROUND_SERVICE = "studio.service";
const LOGIND = [
  "org.freedesktop.login1",
  "/org/freedesktop/login1",
  "org.freedesktop.login1.Manager",
] as const;
const GNOME_POWER = "org.gnome.settings-daemon.plugins.power";
/** Notebook, laptop, portable, sub notebook, convertible and detachable (SMBIOS 7.4.1). */
const LID_CHASSIS = new Set(["8", "9", "10", "14", "31", "32"]);
/** Desktop, tower, mini tower, rack server, all-in-one, mini PC and other cases without a lid. */
const LIDLESS_CHASSIS = new Set([
  "3",
  "4",
  "5",
  "6",
  "7",
  "13",
  "15",
  "17",
  "23",
  "24",
  "35",
  "36",
]);

/** Undefined for anything that could not be read. */
const quiet = <T>(work: Promise<T>): Promise<T | undefined> => work.catch(() => undefined);

/** `systemctl show` prints one block of `Key=value` lines per unit, also for a unit that is missing. */
export function unitsOf(shown: string | undefined): ReadonlyMap<string, Record<string, string>> {
  const units = new Map<string, Record<string, string>>();
  for (const block of (shown ?? "").split(/\n\s*\n/)) {
    const unit = Object.fromEntries(
      block.split("\n").flatMap((line) => {
        const at = line.indexOf("=");
        return at < 1 ? [] : [[line.slice(0, at).trim(), line.slice(at + 1).trim()]];
      }),
    );
    if (unit.Id) units.set(unit.Id, unit);
  }
  return units;
}

/** One answer from several: any `fail` fails, and `pass` needs every one of them. */
const all = (checks: ReadonlyArray<Check>): Check =>
  checks.includes("fail")
    ? "fail"
    : checks.length === 0 || checks.includes("unknown")
      ? "unknown"
      : checks.includes("warn")
        ? "warn"
        : "pass";

const starts = (unit: Record<string, string> | undefined): Check =>
  unit === undefined || !unit.LoadState
    ? "unknown"
    : unit.LoadState === "loaded" && unit.UnitFileState === "enabled"
      ? "pass"
      : unit.LoadState === "loaded" && !unit.UnitFileState
        ? "unknown"
        : "fail";

async function powerOf(io: LinuxAwayIo): Promise<Check> {
  const folder = "/sys/class/power_supply";
  const names = await quiet(io.names(folder));
  if (names == null) return "unknown";
  const read = async (name: string, field: string) =>
    (await quiet(io.text(`${folder}/${name}/${field}`)))?.trim();
  const supplies = await Promise.all(
    names.map(async (name) => {
      const [type, online, status, scope] = await Promise.all(
        ["type", "online", "status", "scope"].map((field) => read(name, field)),
      );
      return { type, online, status, scope };
    }),
  );
  // A mouse or a headset reports its battery here too, with the scope "Device".
  const own = supplies.filter((supply) => supply.scope !== "Device");
  if (own.some((supply) => supply.type === undefined)) return "unknown";
  const batteries = own.filter((supply) => supply.type === "Battery");
  const feeds = own.filter((supply) => supply.type === "Mains" || supply.type === "USB");
  if (batteries.some((battery) => battery.status === "Discharging")) return "warn";
  if (feeds.some((feed) => feed.online === "1")) return "pass";
  if (feeds.some((feed) => feed.type === "Mains" && feed.online === "0")) return "warn";
  // A desktop computer lists no supply at all: it runs only while it is plugged in.
  if (batteries.length === 0) return own.length === 0 ? "pass" : "unknown";
  return batteries.every((battery) => /^(Charging|Full|Not charging)$/.test(battery.status ?? ""))
    ? "pass"
    : "unknown";
}

/** GNOME's automatic suspend on AC power: what it does, and after how many seconds. */
const suspends = (kind: string | undefined, seconds: string | undefined): Check => {
  const does = kind?.trim().replace(/^'|'$/g, "");
  const after = seconds?.trim().match(/^(?:u?int32 )?(-?\d+)$/)?.[1];
  if (does === "nothing" || (after !== undefined && Number(after) <= 0)) return "pass";
  if (does === undefined || does === "" || after === undefined) return "unknown";
  return "fail";
};

/** The power settings GDM's login screen was given; a line that starts with `#` only shows a default. */
export function greeterPower(text: string): { type?: string; timeout?: string } {
  let section = "";
  const found: { type?: string; timeout?: string } = {};
  for (const line of text.split("\n")) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*$/)?.[1];
    if (header !== undefined) section = header.trim();
    if (section !== "org/gnome/settings-daemon/plugins/power") continue;
    const type = line.match(/^\s*sleep-inactive-ac-type\s*=\s*(.+?)\s*$/)?.[1];
    const timeout = line.match(/^\s*sleep-inactive-ac-timeout\s*=\s*(.+?)\s*$/)?.[1];
    if (type !== undefined) found.type = type;
    if (timeout !== undefined) found.timeout = timeout;
  }
  return found;
}

async function sleepOf(
  io: LinuxAwayIo,
  units: ReadonlyMap<string, Record<string, string>>,
): Promise<{ session: Check; login: Check; lid: Check }> {
  const [can, properties, closed, type, timeout, greeter, manager, buttons, chassis] =
    await Promise.all([
      quiet(io.run("/usr/bin/busctl", ["call", ...LOGIND, "CanSuspend"])),
      quiet(
        io.run("/usr/bin/busctl", [
          "get-property",
          ...LOGIND,
          "IdleAction",
          "HandleLidSwitch",
          "HandleLidSwitchExternalPower",
        ]),
      ),
      quiet(io.run("/usr/bin/busctl", ["get-property", ...LOGIND, "LidClosed"])),
      quiet(io.run("/usr/bin/gsettings", ["get", GNOME_POWER, "sleep-inactive-ac-type"])),
      quiet(io.run("/usr/bin/gsettings", ["get", GNOME_POWER, "sleep-inactive-ac-timeout"])),
      quiet(io.text("/etc/gdm3/greeter.dconf-defaults")),
      quiet(io.text("/etc/X11/default-display-manager")),
      quiet(io.names("/proc/acpi/button/lid")),
      quiet(io.text("/sys/class/dmi/id/chassis_type")),
    ]);
  const sleepless = units.get("sleep.target")?.LoadState === "masked";
  const never =
    sleepless ||
    units.get("suspend.target")?.LoadState === "masked" ||
    /^s "na"$/.test(can?.trim() ?? "");
  // What logind may do and still leave the computer on. Powering off is not a kind of sleep.
  const staysOn = (action: string): boolean =>
    /^(ignore|lock)$/.test(action) ||
    (never && action === "suspend") ||
    (sleepless && /^(sleep|hibernate|hybrid-sleep|suspend-then-hibernate)$/.test(action));
  const words = [...(properties ?? "").matchAll(/^s "([^"]*)"\s*$/gm)].map((match) => match[1]!);
  const [idle, lid, lidOnPower] = words.length === 3 ? words : [];
  // logind's own idle action holds for the session and for the login screen.
  const system: Check = idle === undefined ? "unknown" : staysOn(idle) ? "pass" : "fail";
  const gnome = /(^|:)GNOME(:|$)/i.test(io.desktop ?? "");
  // Where suspend is impossible, a setting that says "suspend" does nothing. One that does not read
  // may still say to power off.
  const asleep = (kind: string | undefined, otherwise: Check): Check =>
    never && kind?.trim().replace(/^'|'$/g, "") === "suspend" ? "pass" : otherwise;
  const session = all([system, gnome ? asleep(type, suspends(type, timeout)) : "unknown"]);
  const gdm = /\/gdm3?\s*$/.test(manager ?? "");
  const given = greeter ? greeterPower(greeter) : {};
  // Without a value of its own the login screen follows a default that this user cannot read.
  const explicit: Check =
    given.type?.replace(/^'|'$/g, "") === "nothing" || given.timeout === "0"
      ? "pass"
      : given.type !== undefined && given.timeout !== undefined
        ? "fail"
        : "unknown";
  const login = all([system, gdm ? asleep(given.type, explicit) : "unknown"]);

  const form = chassis?.trim() ?? "";
  const lidClosed = /^b true$/m.test(closed ?? "")
    ? true
    : /^b false$/m.test(closed ?? "")
      ? false
      : undefined;
  const hasLid =
    lidClosed === true || (buttons?.length ?? 0) > 0 || LID_CHASSIS.has(form)
      ? true
      : LIDLESS_CHASSIS.has(form)
        ? false
        : undefined;
  // The value for external power is empty while it follows the general one.
  const action = lidOnPower === "" ? lid : lidOnPower;
  return {
    session,
    login,
    lid:
      hasLid === false
        ? "pass"
        : hasLid === undefined
          ? "unknown"
          : // A closed lid also turns the built-in display off, whatever the system does about it.
            lidClosed === true
            ? "warn"
            : action === undefined
              ? "unknown"
              : !staysOn(action)
                ? "warn"
                : lidClosed === undefined
                  ? "unknown"
                  : "pass",
  };
}

/** `nmcli -t`: fields end at a colon, and a colon inside one has a backslash before it. */
const terse = (line: string): ReadonlyArray<string> =>
  line.split(/(?<!\\):/).map((field) => field.replace(/\\(.)/g, "$1"));

/** Whether a NetworkManager connection comes up with nobody signed in. Secrets are never asked for. */
export function connectsAlone(profile: string | undefined): Check {
  if (profile === undefined) return "unknown";
  const values = new Map(
    profile.split("\n").map((line) => {
      const [name = "", ...rest] = terse(line);
      return [name.trim(), rest.join(":").trim()] as const;
    }),
  );
  const auto = values.get("connection.autoconnect");
  const users = values.get("connection.permissions");
  if (auto === undefined || users === undefined) return "unknown";
  if (auto !== "yes" || users !== "") return "fail";
  // 1: the password is in the user's keyring. 2: it is asked for each time.
  const kept = [...values].filter(([name]) =>
    /(?:psk|password|key|leap-password)-flags$/.test(name),
  );
  return all([
    "pass",
    ...kept.map(([, flags]): Check =>
      !/^\d+/.test(flags) ? "unknown" : (Number.parseInt(flags, 10) & 3) !== 0 ? "fail" : "pass",
    ),
  ]);
}

async function networkOf(
  io: LinuxAwayIo,
  units: ReadonlyMap<string, Record<string, string>>,
): Promise<Check> {
  const manager = units.get("NetworkManager.service");
  if (manager?.ActiveState === "active") {
    const listed = await quiet(
      io.run("/usr/bin/nmcli", ["-t", "-f", "UUID,TYPE", "connection", "show", "--active"]),
    );
    if (listed === undefined) return "unknown";
    const links = listed
      .split("\n")
      .map(terse)
      .filter(([, type]) => type === "802-3-ethernet" || type === "802-11-wireless");
    if (links.length > 0) {
      const checks = await Promise.all(
        links.map(async ([uuid]) =>
          connectsAlone(
            await quiet(io.run("/usr/bin/nmcli", ["-t", "connection", "show", "uuid", uuid!])),
          ),
        ),
      );
      // Which of several links carries the traffic is not known here.
      const mixed = checks.includes("fail") && checks.includes("pass");
      return all([starts(manager), mixed ? "warn" : all(checks)]);
    }
  }
  const networkd = units.get("systemd-networkd.service");
  if (networkd?.ActiveState !== "active" || starts(networkd) !== "pass") return "unknown";
  const links = await quiet(io.run("/usr/bin/networkctl", ["list", "--no-legend", "--no-pager"]));
  return /^\s*\d+\s+\S+\s+(?:ether|wlan)\s+routable\s+configured\s*$/m.test(links ?? "")
    ? "pass"
    : "unknown";
}

async function bootOf(
  io: LinuxAwayIo,
  units: ReadonlyMap<string, Record<string, string>>,
): Promise<Check> {
  const [user, linger, target] = await Promise.all([
    quiet(
      io.run("/usr/bin/systemctl", [
        "--user",
        "show",
        BACKGROUND_SERVICE,
        "--property=Id,LoadState,UnitFileState",
      ]),
    ),
    io.uid === undefined
      ? undefined
      : quiet(
          io.run("/usr/bin/loginctl", [
            "show-user",
            String(io.uid),
            "--property=Linger",
            "--value",
          ]),
        ),
    quiet(io.run("/usr/bin/systemctl", ["get-default"])),
  ]);
  return all([
    starts(units.get(SCREEN_SERVICE)),
    starts(unitsOf(user).get(BACKGROUND_SERVICE)),
    // Without lingering the user's services wait for the user.
    linger?.trim() === "yes" ? "pass" : linger?.trim() === "no" ? "fail" : "unknown",
    // The screen service starts with the graphical target.
    target?.trim() === "graphical.target"
      ? "pass"
      : target?.trim() === "multi-user.target"
        ? "fail"
        : "unknown",
  ]);
}

async function restartOf(io: LinuxAwayIo): Promise<Check> {
  const [asked, asks] = await Promise.all([
    quiet(io.text("/run/reboot-required")),
    quiet(io.names("/usr/share/update-notifier")),
  ]);
  if (typeof asked === "string") return "warn";
  // No file says something only where update-notifier-common is there to write it.
  return asked === null && asks?.includes("notify-reboot-required") === true ? "pass" : "unknown";
}

/** `crypttab`: whether the start asks for a passphrase for any disk it opens. */
export function crypttabAsks(text: string): Check {
  const checks = text.split("\n").flatMap((raw): ReadonlyArray<Check> => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return [];
    const [, , key = "none", options = ""] = line.split(/\s+/);
    const set = options.split(",");
    if (set.includes("noauto")) return [];
    // A random key for swap asks nobody. A key file may lie on a disk that itself asks.
    if (key !== "none" && key !== "-") return key.startsWith("/dev/") ? [] : ["unknown"];
    // Whether the security chip or token opens it without a person cannot be seen here.
    return set.some((option) => /^(tpm2|fido2|pkcs11)-|^keyscript=/.test(option))
      ? ["unknown"]
      : ["warn"];
  });
  return checks.includes("warn") ? "warn" : checks.includes("unknown") ? "unknown" : "pass";
}

async function diskOf(io: LinuxAwayIo): Promise<Check> {
  const [source, table] = await Promise.all([
    quiet(io.run("/usr/bin/findmnt", ["-n", "-v", "-o", "SOURCE", "/"])),
    quiet(io.text("/etc/crypttab")),
  ]);
  const device = source?.trim();
  const under = device?.startsWith("/dev/")
    ? await quiet(io.run("/usr/bin/lsblk", ["-n", "-s", "-l", "-o", "TYPE", device]))
    : undefined;
  const types = under?.split("\n").map((line) => line.trim());
  const listed = table === undefined ? "unknown" : crypttabAsks(table ?? "");
  if (listed === "warn") return "warn";
  if (types === undefined || !types.includes("disk")) return "unknown";
  // An encrypted system disk that its table does not describe: nothing says how it is opened.
  return types.includes("crypt") ? "unknown" : listed;
}

export async function readLinuxAwaySystem(io: LinuxAwayIo): Promise<LinuxAwayRows> {
  const units = unitsOf(
    await quiet(
      io.run("/usr/bin/systemctl", [
        "show",
        SCREEN_SERVICE,
        "NetworkManager.service",
        "systemd-networkd.service",
        "sleep.target",
        "suspend.target",
        "--property=Id,LoadState,UnitFileState,ActiveState",
      ]),
    ),
  );
  const [power, sleep, network, boot, restart, disk] = await Promise.all([
    powerOf(io),
    sleepOf(io, units),
    networkOf(io, units),
    bootOf(io, units),
    restartOf(io),
    diskOf(io),
  ]);
  return {
    power,
    sleep: sleep.session,
    clamshell: sleep.lid,
    restart,
    linux: { boot, network, loginSleep: sleep.login, disk },
  };
}
