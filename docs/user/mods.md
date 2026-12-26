# Mods: add your own panels and status to Persi

A mod adds a small panel, a command or a status line to Persi, such as a gauge for your usage limits
or a list of threads that wait for you. Seven are included, and an agent can write one for you. A
mod runs in a sandbox, and only after you read what it may see and approve it.

## Turn on a mod that comes with Persi

1. Open **Settings > Mods**.
2. Under **Persi starters**, press **Review** on the one you want.
3. Read what it may see and press **Approve**.
4. Press **Open**, or search for its name in the command palette.

| Starter           | What you get                                                                   |
| ----------------- | ------------------------------------------------------------------------------ |
| **Quota gauge**   | Usage and reset times by provider, with the fullest limit in the sidebar       |
| **Needs me**      | A sidebar count of threads that wait for you, and what each one needs          |
| **PR radar**      | Your linked pull requests in one panel, failing checks first                   |
| **Headroom**      | Signed-in providers ordered by how much usage they have left                   |
| **Morning brief** | Waiting threads, failed checks, blocked tasks and usage in one panel           |
| **Focus timer**   | A 25-minute timer, with the time left in the sidebar                           |
| **New Year mode** | A Santa hat on the logo, and snow with lights on the coordinator's message box |

New Year mode shows its decorations until January 8, 2027. Until then the sidebar may offer it with
**Turn on**. When it is on, its card also has **Falling snowflakes**, which is off at first.

## Ask an agent to make one

1. In **Settings > Mods**, open **Build a mod yourself or ask an agent**. It shows an example, and
   the path of the folder where mods live on this computer.
2. Press **Copy example**.
3. Paste it into a thread on the same computer and say what you want. For example: "Make a mod like
   this one that shows how many threads are working in each project. Put it in its own folder inside
   the mods folder, then check it with `persi mods validate`." Give the agent the path from step 1.
4. When it is done, go back to **Settings > Mods** and press **Refresh**.
5. Read the files, or ask another agent to review them. Then press **Review and approve** and
   **Approve**.

The folder must have the same name as the mod. The check prints what the mod asks for and a content
hash. The approval window shows the same hash, so you know that you approve the files that were
checked. If `persi` is not found in the terminal,
[install the command](./command-line.md#install-it-from-the-app).

A mod from someone else works the same way. Put its folder in the mods folder, press **Refresh**,
and read it before you approve it.

The [reference for mod authors](../studio/mods.md) has every event, permission and panel element.
More examples are in [`examples/mods`](../../examples/mods).

## What a mod can see

A mod sees nothing about your work unless it asks and you approve. It can ask for:

- thread titles, project names and status, but not messages
- permission to open a thread, only right after you used the mod
- each provider's used percent, reset time and sign-in state, but not the account or plan
- branch names and pull request titles in every project on the computer, their state and counts of
  changes, but not files or paths
- titles, acceptance criteria and progress of [SpecWeave](https://spec-weave.com) work, but not
  files
- names and kinds of what the open thread produced, but not the contents

A mod has no network, no files and no credentials. It cannot answer an approval, choose an account,
change a setting or start an agent.

## Change, turn off or remove a mod

- **Change:** an edit to `mod.json` or to the mod's main file pauses the mod. It shows **Changed,
  paused** until you approve it again. Other files in the folder are not part of the check.
- **Turn off:** press **Turn off** on its row. Its files stay.
- **Remove:** delete its folder from the mods folder and press **Refresh**. You can turn off a
  starter, but not delete it.

If a mod breaks, its row says **Stopped with an error** and the reason. **Cannot load** means that
its files have a problem, which is named below it.

## Limits

- **Every mod is off until you approve it.** Only a person can do that, in the desktop app or in a
  paired browser window. An agent or the command line cannot.
- **Mods show on web and desktop**, not in the iPhone and Android apps.
- **They run from one computer**, the main one your app is connected to. A mod you approve there
  runs in every window connected to it.
- **Persi reads at most 32 mods**, starters included. A mod of yours with a starter's name hides
  that starter.
- **A mod remembers nothing** after the app restarts.
- **Mods are free to run.** They use no model. Asking an agent to write one counts toward your
  usage.
