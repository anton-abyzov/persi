# Persi Mods

Mods customize the workbench: they add command palette entries, a short status in the sidebar, toasts, and panes. They are shaped like [Claude Code mods](https://code.claude.com/docs/en/plugins/mods/overview): one module exports `register(on)`, and every hook is `($, e, next)`.

A mod belongs to a Persi host. Every client of that host (browser, desktop app) runs the same approved mods. In this first version clients run the mods of their primary environment only.

A mod has one of three origins, and the app always says which:

| Origin  | Where its files are                                    | Who can change them               |
| ------- | ------------------------------------------------------ | --------------------------------- |
| Starter | Inside Persi                                           | A Persi release                   |
| Machine | `<studio home>/userdata/mods/<name>/`                  | You, or an agent you asked        |
| Project | `<project>/.specweave/mods/<name>/`, in its repository | Anyone who can change the project |

Whatever its origin, a mod runs only after a person approves its exact contents on that machine.

## Ask an agent for a mod

Ask in any thread on the machine, for example "make me a pane that lists the sessions waiting for review". The agent writes the mod and calls the `mod_propose` tool with its name, its `mod.json` and its one module.

1. The files are checked with the same rules as `specweave-studio mods validate`. If they are not a loadable mod, the agent gets the problems back, nothing is written and no card appears.
2. Otherwise the mod is saved as pending in `<studio home>/userdata/mods/<name>/`, replacing an earlier proposal of the same name, and an approval card appears in the thread. The card shows the mod's description, each permission in plain words, the SHA-256 of its files and, folded, its source.
3. Press **Approve**. The mod starts in every open window of that machine without a reload, and a pane it opens shows as a tab beside the chat. **Decline** leaves the mod pending; you can still approve it later in **Settings > Mods**.

Nothing of the mod runs before you approve. Approve is yours alone: an agent, a routine or code cannot answer it, also in a thread on Full access. It approves exactly the hash on the card. If the files changed after the card was shown, nothing is approved and the card says so; ask the agent to propose the mod again. A proposal for a mod that is already approved at other contents pauses it ("Changed, paused") until you approve the new contents.

An agent cannot propose a mod under a starter's name: the proposal is refused before anything is written, and the agent is told to choose another name. Only a folder you put in the mods folder yourself hides a starter.

The tool returns to the agent at once and never reports an approval; your answer reaches the agent as its next message. `scope` is `"machine"` unless the agent passes `"project"`; see [Share a mod with your team](#share-a-mod-with-your-team).

## Install from a link

A mod's page in the catalog on [verified-skill.com/mods](https://verified-skill.com/mods) can open the desktop app with a link of this form:

```
studio://install-mod?slug=<name>&sha256=<hash>
```

The link holds the mod's name and the SHA-256 the page showed, and nothing else. Every other parameter is ignored.

1. The machine downloads the mod from `https://verified-skill.com/api/v1/mods/<name>` and from nowhere else. It follows no redirect, reads only an answer sent as JSON, stops after 15 seconds and stops reading once the answer is larger than a mod can be.
2. It saves nothing unless the files hash to exactly the link's hash, pass the same rules as `specweave-studio mods validate`, and are named as the link says.
3. The mod is then saved as pending in `<studio home>/userdata/mods/<name>/`, and a notice shows its approval card: description, permissions in plain words, the SHA-256 and, folded, the source. No thread is needed.
4. Press **Approve**. As with any mod, only a person's own session can approve, and only the hash on the card. Closing the notice or pressing **Decline** approves nothing, and the machine then removes the folder this link wrote. It removes only a folder it made where there was none, that still holds exactly those two files and that nobody approved. A folder you agreed to replace, approved or turned off is yours from then on and is never removed by a link. After **Decline** the notice closes and says whether the files were removed or the mod stays pending.

The card reads the files it shows from the mods folder, so they are saved before the card appears. That is why an unapproved folder is taken away again instead of never being written.

A machine acts on one link at a time and starts at most 6 downloads a minute. Past that it answers "Too many install links at once" and downloads nothing. A window asks about the same mod at the same hash once, however often the link is opened.

Anything else ends with one plain sentence and writes nothing: a name the catalog does not list, an answer from another address, a download over the limits (16 KB for `mod.json`, 256 KB for the module), an answer that is not a mod, or files that are not the ones the link names.

A link never replaces your own files unasked. If the mods folder already holds a mod of that name with other contents, the notice shows both hashes and waits for **Replace and review**. The folder is looked at again at the moment of the write: when it is no longer the one you saw, nothing is written and the notice asks again with the new hash. A link or a plain file of that name is refused at once, and nothing is downloaded. If it holds exactly the link's contents, nothing is written and the card is for the files that are there. Files a link writes always wait for the card, also when you approved the same contents under that name before and removed the folder since.

For a starter that is built into Persi, nothing is downloaded. When the link names the built-in contents, the app opens **Settings > Mods** at that starter so you approve it there. When it names other contents, the app says so; update Persi to get the newer starter.

## Install a mod by hand

1. Check it: `specweave-studio mods validate path/to/my-mod`. It prints the mod's permissions and a content hash, or what is wrong.
2. Copy the folder into the host's mods folder, `<studio home>/userdata/mods/<name>/`. `specweave-studio mods list` prints each mod's status. **Settings > Mods** shows the folder's path under **Build a mod yourself or ask an agent**.
3. Open **Settings > Mods**, read what the mod asks for, and approve it. The dialog shows the same content hash as the validate command.

A mod runs only after you approve its exact contents. Editing `mod.json` or the module afterwards pauses the mod ("Changed, paused") until you approve again. **Turn off** stops a mod without deleting it. Approvals are stored in `<studio home>/userdata/mod-approvals.json`, outside the mods folder, so a mod cannot approve itself.

Every window follows the mods folder and the approvals: a mod that is approved starts, one that is edited or turned off stops, and one approved at new contents restarts, within a few seconds and without a reload.

Seven starters are already in the app: `quota-gauge`, `needs-me`, `pr-radar`, `headroom`, `morning-brief`, `focus-timer` and `new-year`. Open **Settings > Mods**, find **Persi starters**, review one and approve it. There is nothing to copy. A local folder with a starter's name hides that starter. Persi loads at most 32 mods on a machine, all origins counted together; see [Names and limits](#names-and-limits).

Twenty-one starter mods ship in [`examples/mods`](../../examples/mods). Each is one `mod.json` and one `register.js`, asks for the fewest permissions it can, and says something useful before any data arrives.

| Reads                | Mods                                                                                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Usage limits         | `quota-gauge` (how full each limit is, with the fullest provider in the sidebar), `headroom` (which provider has the most room), `quota-trend` (a line since the app started), `reset-countdown` (toasts) |
| Sessions             | `needs-me` (a sidebar count of sessions waiting on you), `fleet-board` (working, waiting and idle), `stale-sessions` (untouched for days)                                                                 |
| Git                  | `pr-radar` (linked pull requests, failing checks first), `checks-watch` (a toast when checks turn), `branch-hygiene` (behind, ahead or uncommitted)                                                       |
| SpecWeave            | `increment-standup`, `increment-progress`, `blocked-tasks`, `ready-to-close`, `verify-watch`, `ac-trace-lint`                                                                                             |
| Several of the above | `morning-brief` (what needs you, failing checks, blocked tasks and usage in one pane), `project-pulse` (one row per project)                                                                              |
| The open session     | `artifact-shelf` (what it produced, by kind)                                                                                                                                                              |
| Nothing              | `focus-timer` (a 25 minute timer; it asks for no permissions), `new-year` (New Year mode; it asks for no permissions)                                                                                     |

A mod has no storage, so `quota-trend` and `checks-watch` keep what they have seen in memory and start over when the app restarts. `node scripts/studio-mods/verify-examples.mjs <report-dir>` validates every example, runs it headless in the sandbox with empty data, with a small fixture and with every list at its cap, saves a picture of each main pane, and runs the cases in `example-cases.mjs`: readings the host can send that a fixture does not hold (a signed-out provider that still carries its last readings, the same increment id in two projects) and behaviour over hours.

## Share a mod with your team

Commit a mod folder under `.specweave/mods/<name>/` in a project's repository. Every machine that has the project in Persi then offers the mod, as pending. To make one from chat, ask an agent to share it: it calls `mod_propose` with `scope: "project"`, which writes the folder into the project of the thread that asked (never another project) and shows the same approval card. The agent is told the folder's path so it can commit it. `specweave-studio mods list --project <folder>` prints what a project folder shares, the way every machine reads it.

`scope: "project"` writes into the project's own folder, in its repository, so it is held to what the thread may change there:

- **Refused in plan mode, in a thread that asks before it changes files, and in a thread that works in a worktree.** The first two may not change the project's files by themselves; the third works in another checkout, and the project's folder is outside it. The agent is told to propose the mod for this machine instead (`scope: "machine"`), and you commit the folder to `.specweave/mods` yourself.
- **Only the proposal's two files are written, and nothing is deleted.** A new mod gets a new folder. In a folder that exists, `mod.json` and the module the manifest names are replaced, and only when the folder holds nothing else. A folder with any other file or folder in it (a README, a helper, the module under its old name, a link) is refused, and the refusal names what is there. Move or remove those yourself, or use another name.
- **Never into a folder that is not there.** A project whose folder was deleted, or is on a drive that is not mounted, gets nothing: the folder is not made again.

Sharing carries the files and nothing else:

- **Approval is per machine and per person.** Each teammate reviews the mod and approves it on their own machine, on the card or in **Settings > Mods**. An approval is kept in that machine's `mod-approvals.json`, never in the repository, and never syncs. A teammate's approval, a pull, a branch switch, an agent, a routine and Full access approve nothing.
- **Any change pauses it.** A pull, a checkout or an edit that changes `mod.json` or the module makes the mod "Changed, paused" until you approve the new contents. Switching back to the bytes you approved runs it again; nothing new was approved.
- **The origin is always shown.** The approval card, **Settings > Mods** (under **Project mods**, grouped by project) and the mod's pane name the project the mod comes from. A thread in a project with mods that wait for review shows one quiet line, "This project includes N mods", that opens Settings.
- **Approvals are kept apart by origin and project.** A project mod's approval is stored under a key that names the project (`project:<project id>:<name>`) and says so in the record. It never counts for a machine mod or a starter of the same name and contents, or for the same mod in another project, and theirs never count for it. A card for a project's mod carries the project in its id and approves only that project's mod.

Project mods are read as carefully as machine mods, with the same name rules and size limits. `.specweave/mods` must be a real folder inside the project: when `.specweave` or `mods` is a link or a file, or the path leaves the project's folder, nothing in it is offered and a proposal is not written there. A linked mod folder, or a linked `mod.json` or module, is listed as invalid and never runs. A mod's module is one plain file name beside `mod.json`, so no path leaves the mod's folder.

Persi reads project mods from your own code projects that have a folder: the first 20 in the order they were added, leaving out archived projects, the personal assistant and projects a check or an agent made for itself. A thread's worktree belongs to its project and is not a second source: the project's own folder is what is read, so a mod on a branch is offered once that branch is checked out there. Two projects on the same folder count as one. Only each project's `.specweave/mods` folder is watched, never its tree, and only while it is a real folder inside the project: that is checked before a watch starts and every few seconds while one runs, so a folder a pull turns into a link or a file is let go of and nothing behind the link is watched. A folder that appears after a pull is noticed within a few seconds. Adding, archiving, deleting, moving or renaming a project takes effect at once: an archived or deleted project's mods stop in every window, and its folder is no longer watched.

### Names and limits

A name loads once on a machine. When the same name exists in more than one place:

1. A folder in the machine's mods folder holds its name. It hides a starter of that name, as before.
2. A starter holds its name against every project. A project mod named like a starter is never loaded, also when a machine folder already hides that starter.
3. A project mod never takes a name the machine's folder holds, and between two projects the one added to Persi first keeps the name.

A project mod that loses is not hidden and hides nothing: it is listed under its project as "Cannot load" with the reason, and the mod that holds the name keeps running. Rename one of them to load both. So a pull can never replace, stop or pass for a mod you installed or a starter. `mod_propose` refuses up front what these rules would refuse, and refuses any proposal that would take a name from another origin: a machine proposal under a project mod's name, a project proposal under a machine mod's or another project's.

Persi loads at most 32 mods on a machine, counted together, because each one is a frame in every window. Slots go to the machine's folders first (in name order), then to the starters, then to project mods in the order their projects were added, at most 8 per project (in name order). A project therefore never pushes out a machine folder or a starter. Folders past a limit are not listed. `mod_propose` refuses a proposal for a folder the list does not hold when its limit is reached (also an update to a folder that hand-placed folders pushed past the limit), and says so, instead of writing a mod that could never be approved.

## Write a mod

```
my-mod/
  mod.json
  register.js
```

`mod.json`:

```json
{
  "name": "my-mod",
  "version": "0.1.0",
  "description": "What it does, in one line",
  "main": "./register.js",
  "permissions": ["threads:read"]
}
```

The name must match the folder: lowercase letters, digits and dashes. The module is one plain JavaScript file (no imports) of at most 256 KB, and `mod.json` may be at most 16 KB. The module runs in a worker, so it has timers but no `document` or `window`, and top-level `await` is not available.

`register.js`:

```js
export function register(on) {
  let count = 0;
  on("app.start", ($, e, next) => {
    $.command.register({ name: "count", description: "Open the counter" });
    return next(e);
  });
  on("command.run", { name: "count" }, ($) => $.ui.open({ id: "counter", title: "Counter" }));
  on("ui.render", { component: "Pane", requestId: "counter" }, () =>
    h(
      "Box",
      { direction: "row", gap: 2 },
      h("Text", { tone: "strong" }, `Pressed ${count}`),
      h(
        "Button",
        {
          onPress: () => {
            count++;
          },
        },
        "Press",
      ),
    ),
  );
}
```

`on(event, matcher?, hook)` adds a hook. A matcher is an object whose keys must equal the event's fields. A hook that returns without calling `next` answers for itself; `next({ ...e, x })` passes a changed event on.

### Events

| Event               | Fields                                        | Notes                                              |
| ------------------- | --------------------------------------------- | -------------------------------------------------- |
| `app.start`         | `surface` (`web` or `desktop`), `permissions` | Once, when the mod starts                          |
| `command.run`       | `name`                                        | The user picked one of the mod's palette commands  |
| `ui.render`         | `component: "Pane"`, `requestId`              | Return a tree for an open pane                     |
| `threads.changed`   | `threads`                                     | Needs `threads:read`; sent when sessions change    |
| `specweave.changed` | `increments`, `truncated`                     | Needs `specweave:read`; sent when progress changes |
| `usage.changed`     | `providers`, `truncated`                      | Needs `usage:read`; sent when a reading changes    |
| `git.changed`       | `projects`, `truncated`                       | Needs `git:read`; sent when a project changes      |
| `artifacts.changed` | `threads`, `truncated`                        | Needs `artifacts:read`; sent when the list changes |

Open panes redraw after every event and after a button press. A pane is a tab in the right panel of the open thread and follows you to the thread you open next; closing the tab closes the pane. On a narrow window, or with no thread open, the pane is a dialog instead.

### `$`

| Call                                                             | What it does                                                             |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `$.command.register({ name, description })`                      | Adds a palette entry (up to 16)                                          |
| `$.ui.status(text)`                                              | Short sidebar status (40 characters); `undefined` clears it              |
| `$.ui.status(stats)`                                             | Counts as sidebar icons; see Stats                                       |
| `$.ui.scene(name)`                                               | Asks the app for a window decoration; see Scenes                         |
| `$.ui.toast(text)`                                               | A toast; at most three per ten seconds                                   |
| `$.ui.open({ id, title })`, `$.ui.close(id)`, `$.ui.redraw(id?)` | Panes (up to four per mod), each a tab beside the open thread            |
| `$.threads.list()`                                               | Needs `threads:read`                                                     |
| `$.threads.open(id)`                                             | Needs `threads:open`; only within five seconds of the user using the mod |
| `$.specweave.list()`                                             | Needs `specweave:read`; the same summary `specweave.changed` carries     |
| `$.usage.summary()`                                              | Needs `usage:read`; the same summary `usage.changed` carries             |
| `$.git.summary()`                                                | Needs `git:read`; the same summary `git.changed` carries                 |
| `$.artifacts.list()`                                             | Needs `artifacts:read`; the same summary `artifacts.changed` carries     |
| `$.mod()`                                                        | The mod's name, surface and permissions                                  |

### Stats

Report counts as a list instead of text. Each stat is a glyph and a count in the sidebar: its label and detail are the tooltip, and pressing it runs `onPress`. An icon exists only while its count is above zero. A count must open exactly what it counts and match something the user can see. `needs-me` counts sessions waiting on you, which the sidebar lists, and pressing its count opens exactly those. The SpecWeave and Git examples count tasks, increments, branches and pull requests, which the sidebar never lists, so they open from the palette and report no count.

```js
$.ui.status([
  {
    glyph: "blocked", // blocked, verify, gap, waiting or ready
    count: 8,
    label: "Blocked", // 40 characters
    detail: "Tasks in open increments marked blocked.", // part of the tooltip, 160 characters
    onPress: () => $.ui.open({ id: "blocked", title: "Blocked tasks" }), // optional
  },
]);
```

A mod names a glyph and never ships artwork; the host picks its color and order. A mod sends up to eight stats, and one with an unknown glyph, no label or a count that is not a positive whole number is dropped. A list with nothing left clears the status.

### Scenes

`$.ui.scene("winter")` asks the app to decorate the window, and `$.ui.scene(undefined)` clears it. The app draws the scene: a mod names one and never supplies artwork, colors or styles. An unknown name draws nothing. `winter` is the only scene: a Santa hat on the logo, and settled snow with lights on the input of a coordinator chat. A scene takes no clicks, focus or layout space.

Snowflakes also fall when a person turns on **Falling snowflakes** on the New Year mode card in **Settings > Mods**. It is off by default. The app keeps the choice in the browser or desktop app where it was made, and a mod can neither read nor set it. Snowflakes stay off every message box, in a coordinator or an agent chat, at rest. While a box is resized or scrolled, on a switch between chats, or when a style sheet change alone moves it, one can show over it for a single frame. A new kind of message box takes `ref={shelterFromSnow}` (`apps/web/src/mods/scenes/snowShelter.ts`).

Snowflakes stop under reduced motion, when the browser asks to save data, and on a machine with two cores or 2 GB of memory, and the card then says why, also when slow frames stopped them. They are fewer on a phone or a modest machine, pause while the window is not in front, and thin out when frames run slow.

The app shows `winter` only in season. The dates are in `apps/web/src/mods/scenes/season.ts`; change `until` there to extend it. They are not in the `new-year` mod because an edited mod is paused until a person approves it again. During the season the sidebar offers `new-year` until it is turned on, turned off or dismissed.

Call it as `$.ui.scene?.("winter")` if the mod must also run on an app from before scenes.

### UI trees

`h(type, props, ...children)` builds a tree. The workbench draws it with its own components, so a mod's UI follows the theme. Elements: `Box` (`direction: "row" | "column"`, `gap: 0-6`), `Text` (`tone: default | muted | strong | success | warning | danger`, `mono`), `Button` (`onPress`, `variant: default | outline | ghost`, `disabled`). Strings and numbers are text. Other elements and props are dropped; text is never rendered as HTML. A tree holds at most 400 nodes, 12 levels deep, 2000 characters per text and 8000 characters of text in total; a tree over a limit is not drawn, so keep long lists short.

Four elements show data. They take their content from props, and any children other than a Badge's text are ignored.

| Element     | Props                                                                | Notes                                                                         |
| ----------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `Badge`     | `tone`                                                               | Its text children are the label, up to 80 characters; each child is one node  |
| `Progress`  | `value` (0 to 1), `label`, `tone`                                    | A value outside the range is clamped; anything that is not a number is 0      |
| `Sparkline` | `values` (numbers), `label`, `tone`                                  | The newest 120 finite numbers are drawn; the label is read by screen readers  |
| `Table`     | `columns` (texts), `rows` (arrays of cells, or `{ cells, onPress }`) | Up to 12 columns; a cell is text or a `Badge`, anything else is an empty cell |

```js
h("Table", {
  columns: ["Provider", "Used"],
  rows: providers.map((provider) => ({
    cells: [provider.name, h("Badge", { tone: "warning" }, `${provider.usedPercent}%`)],
    onPress: () => {
      picked = provider.name; // optional; the whole row becomes pressable
    },
  })),
});
h("Progress", { value: 0.82, label: "Weekly: 82%", tone: "warning" });
h("Sparkline", { values: history, label: "Usage over time", tone: "success" });
```

A table counts toward the tree's limits like any other part of it: one node for the table, one per column, one per row and one per cell, so a table of five columns holds about 65 rows. A Badge is one node plus one per child. A Sparkline keeps each point between -1e15 and 1e15. A table row with `onPress` can be reached with Tab and pressed with Enter or Space. Header, cell, badge and label text all count toward the 8000 characters. The host draws the line of a Sparkline and the bar of a Progress from the numbers alone; a mod never supplies a color, a size, a style or a link.

### Permissions

| Permission       | Grants                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `threads:read`   | Session titles, project names, state and attention on this host. Never messages, files or paths                                                                                                                                                                                                                                                                                                                                                                     |
| `threads:open`   | Opening one of those sessions, right after the user used the mod                                                                                                                                                                                                                                                                                                                                                                                                    |
| `specweave:read` | SpecWeave increments of this host's projects: titles, status, acceptance criteria, task titles, task state and the last verify result. Never files, paths, spec prose, who claimed a task, evidence or commands                                                                                                                                                                                                                                                     |
| `usage:read`     | Each provider that is on: its kind ("Claude", "Codex", and "Claude 2" for a second sign-in), whether it is signed in, how full its quota windows are and when they reset. Never the name you gave the provider, the account, its email or login, the plan, credits, tokens or any account identifier                                                                                                                                                                |
| `git:read`       | The branch names and pull request titles of every project on this machine: each project's title, its branch, how far it is ahead and behind, how many files changed, and the number, title, state and checks of the pull requests linked to its sessions. Branch names and pull request titles are your words about your work, in every project, not only the one that is open. Never file names, paths, diffs, remotes, URLs, repository names, commits or authors |
| `artifacts:read` | The titles and kinds of what the session open in this window produced. The session's own title only when the mod also has `threads:read`. Never paths, URLs or parts of one, contents, the messages that named them, or anything of a personal assistant session                                                                                                                                                                                                    |

### SpecWeave progress

With `specweave:read` a mod sees the increments under `<project>/.specweave/increments/` of the first 20 projects on the host that are not archived: open ones, plus those closed in the last seven days (up to 25 per project and 60 in all). The server reads `metadata.json`, `spec.md` (or an older increment's `tasks.md`), `ledger.jsonl` and `reports/verify.json`; it never runs the SpecWeave CLI and never writes. Task state follows the ledger's rules: a claim older than two hours is `stale`, and done or skipped is final. The summary is re-read every 30 seconds while such a mod runs.

```ts
{
  increments: Array<{
    project: string; // the Persi project's title
    id: string; // "0894-consolidate-agent-skills"
    title: string | null;
    status: string; // metadata.json status: active, planned, completed...
    updatedAt: string | null;
    readable: boolean; // false when no tasks could be read
    criteria: Array<{ id: string; text: string }>;
    tasks: Array<{
      id: string;
      title: string;
      status: "planned" | "claimed" | "stale" | "done" | "released" | "skipped" | "blocked";
      criteria: string[]; // AC ids the task cites
      changedAt: string | null; // when the ledger last changed it
      note: string | null; // block or skip reason
    }>;
    malformedLedgerLines: number;
    verify: { ok: boolean; ranAt: string } | null;
  }>;
  truncated: boolean;
}
```

### Usage, Git and artifacts

Each summary is built and bounded by the host, and a mod never chooses what is read: none of the three calls takes input. Every text is cut to a fixed length and every list to a fixed size; `truncated` says that more existed.

```ts
// $.usage.summary() and usage.changed, re-read every 60 seconds
{
  providers: Array<{
    // up to 24, those that are on
    name: string; // the provider's kind, numbered when there are several: "Claude", "Claude 2"
    signedIn: boolean | null; // null when the last check could not tell
    usedPercent: number | null; // the fullest window, 0 to 100
    resetsAt: string | null; // ISO time that window resets
    windows: Array<{
      // up to 8
      kind: "session" | "weekly" | "monthly" | "other";
      label: string;
      usedPercent: number;
      resetsAt: string | null;
    }>;
  }>;
  truncated: boolean;
}

// $.git.summary() and git.changed, re-read every 30 seconds
{
  projects: Array<{
    // up to 20: your projects on this host that are Git repositories
    project: string; // the Persi project's title
    branch: string | null; // null on a detached head
    ahead: number;
    behind: number;
    changedFiles: number; // a count; the files are never named
    pullRequests: Array<{
      // up to 12, open ones first
      number: number;
      title: string;
      state: "open" | "closed" | "merged";
      draft: boolean;
      checks: "passing" | "failing" | "pending" | null;
    }>;
    unreadPullRequests: number; // linked pull requests the app has not read yet
  }>;
  truncated: boolean;
}

// $.artifacts.list() and artifacts.changed
{
  threads: Array<{
    // the session open in this window, when it is on this host
    thread: string; // its title, or "Open session" without `threads:read`
    artifacts: Array<{ title: string; kind: string }>; // up to 40, newest first
  }>;
  truncated: boolean;
}
```

Usage comes from the readings the host already shows in its own usage bars; nothing is fetched for a mod. A provider is named after its kind from a fixed list, and a second one of the same kind gets a number; the name you typed for it ("Claude - Work") is never read. An agent from the ACP registry is "ACP Registry", whichever agent it is.

A Git read never leaves the machine, never asks a pull request host anything and changes nothing in the app. It covers each project's own folder, not the worktrees of its threads, and leaves out archived projects, the personal assistant and projects a check or an agent made for itself. Each folder is asked one thing, `git status`, with Git's own fetching of missing objects turned off: the branch, a count of changed files, and ahead and behind against the upstream ref as it was last fetched. Nothing is fetched, so those two numbers are as old as the last fetch, and a branch with no upstream has neither. It is not the app's own status read, so no cache is dropped and no window is told anything. Pull requests are those linked to the project's threads, as the app last read them for its own use; one it has not read yet is counted in `unreadPullRequests` and not looked up. The same number in two repositories is two pull requests. `truncated` is true when a project or a pull request was left out. Folders that are not repositories take no place among the 20, and at most 60 folders are looked at in one read.

Artifacts are files, pages, documents and links the open session's replies name: `kind` is one of `image`, `video`, `audio`, `html`, `markdown`, `pdf`, `sheet`, `whiteboard`, `form`, `code`, `file`, `link` or `native`. A file's title is its name without its folders. A link's title is the label the reply gave it when that label is plain words; a link with no label, or with a label that holds an address, a host or file name, a numbered or local host with or without a port, `?`, `#`, `@` or a folder, is titled "Link". Relative files are found from the session's working copy, or from its project's folder when it has none. A host from before these summaries answers each call with an error that says to update it.

## Security

Each approved mod runs in its own `<iframe sandbox="allow-scripts">` without `allow-same-origin`, so it has an opaque origin: no workbench DOM, cookies, storage, session or credentials. The frame's content policy is `default-src 'none'` with inline scripts only, which blocks every fetch, WebSocket, image, frame and form.

The mod's code does not run in that frame. A frame can navigate itself (`location.href = …`, a link click, a meta refresh) and no content policy directive prevents it, so code in the frame could carry data out in a URL. The frame only holds a bridge that starts the mod in a dedicated worker and relays its messages. A worker has no document and cannot navigate; it inherits the frame's policy, so its fetches are blocked as well. Network constructors such as `fetch`, `XMLHttpRequest` and `WebSocket` are also removed from the worker and its prototypes before the mod runs. If a mod frame ever loads a second document, the workbench stops that mod. The only way out is `postMessage` to the workbench, which checks every message, bounds every text, and enforces permissions itself.

Only a person's own session can approve a mod, whatever its origin: the app on this machine, a window or phone paired with it, or an approved Persi device. An agent, a routine, the command line and another machine's key are refused, even when they know the mod's name and fingerprint. A window opened with the service's startup link cannot approve either: Settings > Mods tells it to use the desktop app or to pair a window or phone first. Turning a mod off stays open to all of them.

Apart from the starters built into Persi, the server reads a mod only from a real folder inside the machine's mods folder or inside a project's own `.specweave/mods`. A link there (to a folder, to a file or to nothing), or a linked `mod.json` or module, is listed as invalid and never runs, so the fingerprint you approve is always the fingerprint of the files in that folder. A project's `.specweave/mods` that is itself reached through a link offers nothing.

A project's repository is not trusted more than any other source of a mod. Its files are offered as pending on each machine, its approvals live only on that machine under a key no other origin can read or write, and a change to its files from any source pauses it. See [Share a mod with your team](#share-a-mod-with-your-team).

A mod can never answer approvals, grant folder access, choose accounts, change settings or start a provider turn; none of those calls exist. The server only reads and hashes mod files; it never runs them.

An agent can write a pending mod with `mod_propose`, and nothing more. The approval card it shows is answered only by a person, from the machine's own app or a device approved there: the machine refuses Approve from an agent, a routine, another machine's credential and Full access, and `studio_pending_request_respond` refuses the card outright. The approval is for the hash in the card's id, checked against the files again at the moment of approval.

`node scripts/studio-mods/verify.mjs <report-dir>` checks all of this headless against a freshly built server in a private home, including a probe mod that tries to reach the network and to navigate. It ends with three sandbox probes (`scripts/studio-mods/verify-probes.mjs`):

- A proposed mod cannot approve itself. A scripted stand-in agent proposes a mod and answers its own card, the startup link's session calls `mods.approve` and answers the card (once claiming to be a person), and a running mod that holds every permission asks its host to approve it. Each is refused in the app's own words and the mod stays pending; the same answer from the paired window approves it.
- A project mod does not run unapproved. A folder under `<project>/.specweave/mods/` has no frame and no worker while a person approves another hash, that name as the machine's own mod, another project's copy and a starter with the same name and bytes. The exact hash approved for its project runs it, and that approval does not run another project's copy of the same bytes.
- A mod that holds all six permissions cannot reach the network or navigate. fetch, XHR, WebSocket, EventSource, sendBeacon, importScripts, an image, a form, `window.open` and `top.location` are tried in the mod's own frame and in a worker of that frame, and nothing arrives. The same code in a plain frame reaches the network every time, so a probe that sends nothing does not pass by accident. The mod's own code tries them too, in its worker, where the runtime has removed every network entry point.

`node scripts/studio-mods/verify-live.mjs <report-dir>` walks a mod made from chat, headless, with a scripted stand-in agent and one window that loads once: the agent calls `mod_propose`, a proposal that replaces another closes the earlier card, an edit under a waiting card turns Approve off, a session that is not a person's is refused in Settings, on the card and when it answers the card itself, the person approves on the card, the mod runs and its pane opens as a tab, an edit pauses it, and the edited contents run again once they are proposed and approved. It records how long approval to running and edit to paused take (targets: 2 s and 5 s). It then walks a project mod in the same window: committed in the thread's project it is pending and the thread says so, a session that is not a person's cannot approve it, the person's approval in Settings runs it with a pane that names the project, a checkout with other contents pauses it, a `scope: "project"` proposal lands in the project with a card that names it, and a second private home that has the same project folder still lists both mods as pending.

A `studio://install-mod` link can write a pending mod too, and nothing more; see [Install from a link](#install-from-a-link). The link and the catalog's answer are both treated as untrusted: the name is checked before any address or path is built from it, the download has one fixed address, and the files are saved only at the hash the link names. The machine acts on a link only for a person's own session, and the approval that follows is the same one as everywhere else. `apps/server/src/mods/ModInstallLink.test.ts` and `apps/desktop/src/mods/ModInstallUrl.test.ts` hold each refusal, against a stand-in catalog.
