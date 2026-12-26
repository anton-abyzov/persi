# What every agent should know

Write a rule once and Persi gives it to every agent, so you stop repeating yourself in each new
thread. Agents can also save what they learn about a project, so the next thread starts with the
decisions the last one made.

There are three places for this:

| Place                    | Who writes it   | Who gets it                                                  | Good for                     |
| ------------------------ | --------------- | ------------------------------------------------------------ | ---------------------------- |
| **Global instructions**  | You             | Every thread on your machines, in every project and in chats | How you like to work         |
| **Project instructions** | You             | The coordinator and the threads of one project               | The rules of that project    |
| **Project memory**       | Agents, and you | The coordinator and the threads of one project               | Decisions, facts and lessons |

## Write your global instructions

1. Open **Settings > Instructions**.
2. Under **Agent instructions**, type your rules in **Global instructions**. For example: "Answer in
   German. Never delete a file without asking. Run the tests before you say you are done."
3. Click outside the box to save.
4. Open **Effective instructions preview** to read what agents will get.

The box is empty by default and holds up to 32,000 characters. The rules go to every provider, such
as Claude Code, Codex, Grok Build and OpenCode. Saving writes them to every machine that is connected
at that moment. A machine that is offline keeps its old text. When it is back and the texts differ, the
box shows **Mixed**: enter your rules again to give every machine the same text.

Agents get the new text when a session starts or a turn begins. A worker that is already running keeps
what it started with.

## Write the rules of one project

1. Open the project and choose **Project settings**, or press `Cmd+Shift+,` on macOS or `Ctrl+Shift+,` on
   Windows and Linux.
2. Open **Instructions** and type in **Project instructions**, up to 16,000 characters.
3. Press **Save changes**.

They add to your global instructions and never replace them. Rules that should travel with the code,
for people who do not use Persi, belong in a file such as `AGENTS.md` or `CLAUDE.md` in the
repository. Persi leaves those files in effect.

## Let agents remember

You do not have to turn project memory on. Agents are told to save lasting decisions and your stated
preferences, one Markdown file per subject. You can also ask:

> Remember that releases go out on Tuesdays.

Open **Project settings > Instructions** and go to **Project memory** to see every file.

**`CORE.md` is the one that matters most.** Every thread in the project receives it. Keep it to standing
rules, up to 4,500 characters. If a project has no `CORE.md`, threads receive the start of `MEMORY.md`.

**Other files are found by search.** While the project's notes and saved pages fit in about 24,000
characters together, most workers get them in full. After that, agents search them and read what they
need, until the total drops below about 19,000 characters.

To add a note by hand, type a name such as `decision_payments.md` under the list and press **New
file**. Write the note, then press **Save memory**.

## Correct or remove an entry

1. Open **Project settings > Instructions > Project memory**.
2. Open the file. With more than 8 files, a search box and groups appear above the list.
3. Press **Edit**, correct the text and press **Save memory**.
4. To remove it, press **Delete file**, then **Delete memory file**. Press **Download** first if you may
   want it back.

If an agent changed the file while you were typing, Persi refuses the save instead of overwriting the
agent's text. Press **Reload file and discard edit** and make your change again.

Agents have no tool that deletes a note. They mark it as replaced or expired, which hides it from
normal search and leaves the file for you to read. In a project with more than 30 memory files,
Persi adds a weekly routine called **Memory Dream** that marks old notes and keeps `CORE.md` short.
It runs on the project's model and uses its allowance. You can turn it off or delete it under
**Routines**, and it does not come back.

## Where it is stored

Instructions and memory are in Persi's own data on the machine that holds the project. They are not
files in your repository, so they are not in your commits. Persi sends them to the model provider as
part of a thread's context, like your messages. Deleting a project deletes its memory.

If you [link copies of a project](./shared-projects.md#keeping-copies-in-step) on several machines, they
share the project's instructions and memory. To hold one note back, open it and tick **Keep on this
machine**.

## What never to put there

- **Passwords, tokens, API keys and private keys.** These notes are plain text, and every agent in the
  project can read them. Persi looks for common secret patterns and does not sync such a file to your other
  machines, but it still keeps the file. If you see **Secret detected · not synced**, remove the secret
  from the file and replace it with a new one where it is used.
- **Private details about other people** that the work does not need.
- **Logs and status reports.** They go out of date and make search worse.
- **Permission.** A note that says "approved" approves nothing. Agents are told that memory can be out of
  date and cannot overrule you.

## Limits

- One memory file holds up to 256 KiB. A project holds up to 4,096 files and 16 MiB.
- File names end in `.md` and have no folders.
- A chat without a project gets your global instructions but has no project memory.
- You can read and edit memory on web and desktop. The phone apps can change a project's instructions, but
  do not show its memory.
- Instructions guide an agent. They do not block it. To control what it may do without asking, use
  [permission modes](./permission-modes.md) or [team rules](./team-rules.md).
- Long instructions are sent with the work and use part of the model's allowance, so keep them short.
