import { describe, expect, it } from "vite-plus/test";

import { awayLinuxServiceUpdate } from "./screenShareAwayProbes.ts";
import { type LinuxAwayIo, readLinuxAwaySystem } from "./screenShareAwayLinux.ts";

const unit = (id: string, load: string, file = "", active = "inactive") =>
  `Id=${id}\nLoadState=${load}\nActiveState=${active}\nUnitFileState=${file}`;
const profile = (over: Record<string, string> = {}) =>
  Object.entries({
    "connection.id": "Home\\: upstairs",
    "connection.autoconnect": "yes",
    "connection.permissions": "",
    "802-11-wireless-security.psk-flags": "0",
    ...over,
  })
    .map(([name, value]) => `${name}:${value}`)
    .join("\n");

/** An Ubuntu desktop that is set up to be left alone. Each test changes what it is about. */
const ready = {
  units: [
    unit("persi-screen-host.service", "loaded", "enabled", "active"),
    unit("NetworkManager.service", "loaded", "enabled", "active"),
    unit("systemd-networkd.service", "loaded", "disabled"),
    unit("sleep.target", "loaded", "static"),
    unit("suspend.target", "loaded", "static"),
  ],
  "systemctl --user": unit("studio.service", "loaded", "enabled"),
  "systemctl get-default": "graphical.target",
  loginctl: "yes",
  CanSuspend: 's "yes"',
  IdleAction: 's "ignore"\ns "suspend"\ns ""',
  LidClosed: "b false",
  "sleep-inactive-ac-type": "'suspend'",
  "sleep-inactive-ac-timeout": "0",
  active: "11-22:802-11-wireless\n33-44:bridge",
  "11-22": profile(),
  networkctl: "",
  findmnt: "/dev/mapper/vg-root",
  lsblk: "lvm\npart\ndisk",
  files: {
    "/etc/gdm3/greeter.dconf-defaults":
      "[org/gnome/login-screen]\n# logo=''\n[org/gnome/settings-daemon/plugins/power]\nsleep-inactive-ac-type='nothing'",
    "/etc/X11/default-display-manager": "/usr/sbin/gdm3\n",
    "/sys/class/dmi/id/chassis_type": "3\n",
    "/sys/class/power_supply/AC/type": "Mains\n",
    "/sys/class/power_supply/AC/online": "1\n",
  } as Record<string, string>,
  folders: {
    "/sys/class/power_supply": ["AC"],
    "/usr/share/update-notifier": ["notify-reboot-required"],
  } as Record<string, ReadonlyArray<string>>,
};
type Computer = typeof ready;

const read = (over: Partial<Computer> = {}, io: Partial<LinuxAwayIo> = {}) => {
  const computer: Computer = { ...ready, ...over };
  const commands: string[] = [];
  const run = async (file: string, args: string[]) => {
    const line = [file.replace("/usr/bin/", ""), ...args].join(" ");
    commands.push(line);
    if (line.startsWith("systemctl show")) return computer.units.join("\n\n");
    const answer = Object.entries(computer).find(
      ([key, value]) => typeof value === "string" && line.includes(key),
    )?.[1];
    if (typeof answer !== "string") throw new Error(`no answer for ${line}`);
    return answer;
  };
  return readLinuxAwaySystem({
    run,
    text: async (path) => computer.files[path] ?? null,
    names: async (path) => computer.folders[path] ?? null,
    desktop: "ubuntu:GNOME",
    uid: 1000,
    ...io,
  }).then((rows) => ({ ...rows, commands }));
};
const files = (over: Record<string, string>) => ({ files: { ...ready.files, ...over } });

describe("away readiness of a Linux computer", () => {
  it("passes a computer that is set up, without sudo or a request for a secret", async () => {
    const { commands, ...rows } = await read();
    expect(rows).toEqual({
      power: "pass",
      sleep: "pass",
      clamshell: "pass",
      restart: "pass",
      linux: { boot: "pass", network: "pass", loginSleep: "pass", disk: "pass" },
    });
    expect(commands.join("\n")).not.toMatch(/sudo|pkexec|show-secrets/);
  });

  it("says unknown for everything when nothing can be read", async () => {
    const no = () => Promise.reject(new Error("denied"));
    const { commands: _commands, ...rows } = await read({}, { run: no, text: no, names: no });
    expect(rows).toEqual({
      power: "unknown",
      sleep: "unknown",
      clamshell: "unknown",
      restart: "unknown",
      linux: { boot: "unknown", network: "unknown", loginSleep: "unknown", disk: "unknown" },
    });
  });

  it("finds what keeps Persi from starting before anyone signs in", async () => {
    const boot = async (over: Partial<Computer>) => (await read(over)).linux?.boot;
    expect(await boot({ loginctl: "no" })).toBe("fail");
    expect(await boot({ "systemctl --user": unit("studio.service", "not-found") })).toBe("fail");
    expect(await boot({ "systemctl get-default": "multi-user.target" })).toBe("fail");
    expect(await boot({ units: [unit("persi-screen-host.service", "loaded", "disabled")] })).toBe(
      "fail",
    );
  });

  it("does not pass a network that needs a signed-in user", async () => {
    const network = async (over: Partial<Computer>) => (await read(over)).linux?.network;
    for (const change of [
      { "802-11-wireless-security.psk-flags": "1" },
      { "connection.permissions": "user\\:someone" },
      { "connection.autoconnect": "no" },
    ])
      expect(await network({ "11-22": profile(change) })).toBe("fail");
    // Where the password is kept did not read, or the service itself waits to be started.
    expect(await network({ "11-22": profile({ "802-11-wireless-security.psk-flags": "" }) })).toBe(
      "unknown",
    );
    const manager = (file: string) => ({
      units: [unit("NetworkManager.service", "loaded", file, "active")],
    });
    expect(await network(manager("disabled"))).toBe("fail");
    expect(await network(manager(""))).toBe("unknown");
    // One link of two would do, and which one carries the traffic is not known.
    expect(
      await network({
        active: "11-22:802-11-wireless\n55-66:802-3-ethernet",
        "11-22": profile({ "connection.autoconnect": "no" }),
        ...({ "55-66": profile() } as object),
      }),
    ).toBe("warn");
    const networkd = {
      units: [unit("systemd-networkd.service", "loaded", "enabled", "active")],
    };
    expect(await network({ ...networkd, networkctl: "  2 enp3s0 ether routable configured" })).toBe(
      "pass",
    );
    expect(await network({ ...networkd, networkctl: "  2 enp3s0 ether routable unmanaged" })).toBe(
      "unknown",
    );
  });

  it("tells the session's automatic suspend from the login screen's", async () => {
    const session = await read({ "sleep-inactive-ac-timeout": "900" });
    expect([session.sleep, session.linux?.loginSleep]).toEqual(["fail", "pass"]);
    // A commented value only shows a default, which this user cannot read.
    const greeter = await read(
      files({
        "/etc/gdm3/greeter.dconf-defaults":
          "[org/gnome/settings-daemon/plugins/power]\n# sleep-inactive-ac-type='nothing'",
      }),
    );
    expect([greeter.sleep, greeter.linux?.loginSleep]).toEqual(["pass", "unknown"]);
    const idle = await read({ IdleAction: 's "suspend"\ns "ignore"\ns ""' });
    expect([idle.sleep, idle.linux?.loginSleep]).toEqual(["fail", "fail"]);
    const masked = await read({
      "sleep-inactive-ac-timeout": "900",
      units: [unit("sleep.target", "masked", "masked")],
    });
    expect([masked.sleep, masked.linux?.loginSleep]).toEqual(["pass", "pass"]);
    // Without suspend a computer can still power itself off, or not say what it does.
    for (const [idleAction, answer] of [
      ['s "poweroff"\ns "ignore"\ns ""', "fail"],
      ['s "suspend"\ns "ignore"\ns ""', "pass"],
      ["", "unknown"],
    ] as const) {
      const never = await read({ CanSuspend: 's "na"', IdleAction: idleAction });
      expect([never.sleep, never.linux?.loginSleep]).toEqual([answer, answer]);
    }
    expect((await read({}, { desktop: "KDE" })).sleep).toBe("unknown");
    // Another desktop or login screen may power off when idle, so no suspend is no pass.
    const others = await read(
      { CanSuspend: 's "na"', ...files({ "/etc/X11/default-display-manager": "/usr/bin/sddm" }) },
      { desktop: "KDE" },
    );
    expect([others.sleep, others.linux?.loginSleep]).toEqual(["unknown", "unknown"]);
  });

  it("warns about battery power and a lid", async () => {
    const battery = {
      folders: { ...ready.folders, "/sys/class/power_supply": ["AC", "BAT0"] },
      ...files({
        "/sys/class/power_supply/AC/online": "0",
        "/sys/class/power_supply/BAT0/type": "Battery",
        "/sys/class/power_supply/BAT0/status": "Discharging",
      }),
    };
    expect((await read(battery)).power).toBe("warn");
    const laptop = files({ "/sys/class/dmi/id/chassis_type": "10" });
    expect((await read(laptop)).clamshell).toBe("warn");
    const ignored = { IdleAction: 's "ignore"\ns "suspend"\ns "ignore"' };
    expect((await read({ ...laptop, ...ignored })).clamshell).toBe("pass");
    expect((await read({ ...laptop, ...ignored, LidClosed: "b true" })).clamshell).toBe("warn");
    expect((await read({ ...laptop, ...ignored, LidClosed: "" })).clamshell).toBe("unknown");
    const halts = { IdleAction: 's "ignore"\ns "poweroff"\ns ""', CanSuspend: 's "na"' };
    expect((await read({ ...laptop, ...halts })).clamshell).toBe("warn");
  });

  it("tells a waiting restart from a system that would not say", async () => {
    expect((await read(files({ "/run/reboot-required": "" }))).restart).toBe("warn");
    expect((await read({ folders: {} })).restart).toBe("unknown");
  });

  it("warns when a disk asks for a passphrase, and never passes an encrypted one unseen", async () => {
    const disk = async (over: Partial<Computer>) => (await read(over)).linux?.disk;
    const crypt = { lsblk: "lvm\ncrypt\npart\ndisk" };
    const table = (line: string) =>
      files({ "/etc/crypttab": `# name device key options\n${line}` });
    expect(await disk({ ...crypt, ...table("root UUID=1 none luks") })).toBe("warn");
    expect(await disk(table("data UUID=2 none luks,nofail"))).toBe("warn");
    expect(await disk({ ...crypt, ...table("root UUID=1 none luks,tpm2-device=auto") })).toBe(
      "unknown",
    );
    expect(await disk(crypt)).toBe("unknown");
    expect(await disk(table("swap UUID=3 /dev/urandom swap"))).toBe("pass");
  });
});

it("calls the background service current only when it has the app's version", () => {
  const app = { status: "current" } as const;
  expect(awayLinuxServiceUpdate(app, "1.3.50", "1.3.50").status).toBe("current");
  expect(awayLinuxServiceUpdate(app, "1.3.50", "1.3.49").status).toBe("held");
  expect(awayLinuxServiceUpdate({ status: "failed" }, "1.3.50", "1.3.50").status).toBe("failed");
  expect(awayLinuxServiceUpdate(app, "1.3.50").status).toBe("unknown");
});
