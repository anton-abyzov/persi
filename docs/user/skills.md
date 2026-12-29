# Skills: teach your agents once

A skill is a written instruction that an agent loads when a task needs it, such as how you review a
pull request. Persi shows which agent has which skill on each of your computers, and helps you
write, install, update and test them.

A skill is a folder with a file named `SKILL.md` in it. To use one, type `$` in the message box and
pick it. See [commands and skills](./composer.md#commands-and-skills).

## See which agent has which skill

1. Open **Settings > Skills**.
2. At the top, choose the computer. Choose a project too if you want to see the skills in its
   folder. With **All projects** you see the skills that apply to you in every project.
3. Click a skill to read it. **Instructions** shows its text.
4. Under **Discovered by**, use an agent's switch to turn the skill off or on for that agent only.
   Press **Apply** to confirm. Nothing is deleted.

The label beside the switch says when a change counts: **Live**, or **Next session**. To load it in
an open thread, choose **Restart agent session** in the command palette.

Skills under **Built into the agent** come with the agent or its account. You can read about them
here, but not change them.

## Install a skill

Installing and updating use `vskill`, a command-line tool. If Persi says it is missing, run
`npm i -g vskill` on that computer.

1. In **Settings > Skills**, find **Skill repos**. Type `owner/repo` or a GitHub link and press
   **Connect**.
2. If a project is selected at the top, choose **This project** or **You, in every project** under
   **Install for**. With **All projects**, a skill is always installed for you in every project.
3. Press **Install** beside the skill.

Persi lists the skills it finds in `skills/<name>/SKILL.md` or
`plugins/<plugin>/skills/<name>/SKILL.md` in the repo. The search box above finds them by name. It
also finds notes in your Obsidian vault on that computer.

**Versions and updates** compares each skill with its source. Press **Update** for one skill or
**Update all**. A pinned skill keeps its version until you unpin it. To take a skill away again,
open it and press **Remove**. This works for skills that `vskill` installed.

**Not tracked by vskill** appears while **All projects** is selected and you have skills you copied
by hand. **Adopt** links such a skill to the connected repo it matches, so updates reach it.
**Add to** followed by a repo name opens a pull request that adds the skill to that repo.

## Write a skill

1. Press **New skill** in **Settings > Skills**, or in the list behind the **Skills** button in the
   message box.
2. Under **What should this skill do?**, describe it and press **Generate draft**. Or press **Write
   myself**, or **Paste SKILL.md** if you have the text.
3. Check the name, **When to use**, the instructions and the version. **Save draft** keeps your work
   in Persi. A draft is not published or installed yet.
4. Under **Publication destination**, enter a GitHub repository and choose **Private** or
   **Public**. Tick the box and press **Publish for review**.
5. When it says **Published**, press **Choose where to apply**. Pick Codex, Claude or Grok Build
   (Cursor account), press **Preview application**, then **Apply version**.

Publishing adds the file to that repository as a commit and submits it to the registry at
`verified-skill.com`, where automated scans check it. Anyone can read a public skill. The computer
needs the GitHub CLI, signed in to an account that may write to the repository. A public skill needs
a public repository. A private skill needs a private repository, a private workspace in the registry
and `vskill auth login`.

You do not have to publish. Put the skill in a folder of its own, where your agent looks for skills,
and press **Rescan**. For Claude Code in one project that is `.claude/skills/my-skill/SKILL.md`. For
Codex it is `.agents/skills/my-skill/SKILL.md`.

To change a skill later, open **Instructions** and press **Edit and publish**. If Persi says that a
saved draft is still there, **Use selected copy** starts from the skill instead.

## Fix copies that differ

Two agents can hold different copies of one skill. Persi then shows **Copies differ**.

1. Open the skill and choose **Compare**.
2. Under **Content to keep**, choose the good copy and read the differences.
3. Tick the copies to replace and press **Choose this copy**.
4. Check the preview and press **Confirm replacement**.

## Use the same skills on every computer

1. In **Settings > Skills**, press **Across machines**. You see one row per skill and one column per
   computer. A computer that could not be read says why.
2. Go back to **On** followed by your computer's name. Under **Versions and updates**, press **Also
   add on…** beside a skill.
3. Tick the computers and read what each one gets.
4. Press the button that starts with **Save on** and names the computers. Most results have their
   own **Undo**, and **Retry failed** tries the others again.

**Keep updated on these machines** remembers your choice. The next time you update the skill, Persi
offers the same computers again. It does not update them by itself.

**Also add on…** is for skills from a GitHub repo that are installed for every project. For a skill
in the registry, open it and press **Install on several…** or **Push to machines…**. That installs
one exact version for Codex, Claude Code or Cursor and pins it. Every connected computer is ticked
at first, so untick the ones you do not want. If the skill has settings that only Claude knows, tick
Claude Code too, or Persi reports a failure because it cannot confirm the files.

Open threads are not restarted. They keep the old version until their next session.

## Test if a skill helps

**Evals** runs Claude on the same questions with the skill and without it, and compares the answers.

1. Open a skill and choose **Evals**.
2. Press **Add case** and write a prompt and the expected answer. Or press **Draft cases with
   model**, then **Review** and **Approve** each draft.
3. Press **Save cases to skill** and confirm. For a skill outside the project folder, the button is
   **Save in app data**.
4. Choose a model under **Run with**. The line below says how many calls the run makes.
5. Tick **I read every case** and press **Start**.

The result is **Helps**, **Hurts**, **Saturated** (Claude already passes without the skill) or
**Cannot tell**. With fewer than 15 cases it is only a direction. From 15 cases, Persi keeps some
aside: a **Dev** run guides your edits, and a **Holdout** run gives the verdict.

Every call counts toward your Claude subscription. Five cases with three repeats make 45 calls.
Above 100 calls, Persi asks again before it starts.

## If a skill is missing

- **It says Cannot run here.** The skill names a tool, program or system that this computer lacks.
  Authors can read [how to declare what a skill needs](../studio/workflow-capabilities.md).
- **The thread works in its own folder.** Persi links the project's skills into that folder, also
  those you keep out of Git. To leave one out, put its name on a line of its own in
  `.agents/skills/.no-worktree-links`.
- **The agent is a second Copilot account.** An account with its own `COPILOT_HOME` reads the skills
  in that folder, and also your personal ones in `~/.agents/skills` and `~/.copilot/skills`.
- **The agent is Muse Code.** It loads a project's skills only from folders you trust.
  [Add the folder to its list](./providers-muse.md#let-muse-code-use-a-projects-skills).

## Limits

- **Skills are managed on web and desktop**, not in the iPhone and Android apps.
- **Grok Build (Cursor account), Antigravity and Muse Code** have no switch for a single skill.
  Skills from a Claude plugin turn on and off together with the plugin.
- **A copy that comes from a plugin or the agent itself** cannot be edited or replaced here.
- **Generate draft** sends your description to the model you choose, and counts toward that
  provider's usage or bill.
- **Evals need a Claude subscription.** They refuse accounts that are billed per token. Claude can
  only load the skill and read its files during a run, so a skill that must run commands or browse
  cannot be tested this way.
- **A private repo is read with the GitHub sign-in of the computer you selected.** It is not sent to
  the registry when you connect it or install from it.
- **Across machines compares up to 32 computers**, the one you selected included.
