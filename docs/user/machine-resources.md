# See what slows your computer down

Find out which chat, preview or app is using your processor and memory, and stop the part that Persi
started. It works for the computer in front of you and for every other machine you have connected.

## Find the cause

1. Look at the small meter at the top of **Overview** or of a project. It shows the load of this
   computer, for example "8% CPU · 31% RAM". When one thing uses more than a quarter of the
   processor for 15 seconds, the meter names it. An app that Persi did not start is marked **not
   Persi**.
2. Point at the meter for details, or click it to keep them open. You see processor, memory and free
   disk space, what Persi itself uses, the busiest projects, and **Top users**.
3. Choose **Open leaderboard**, or scroll to **Machine resources** on **Overview**.
4. Pick a machine, then sort by **CPU** or **RAM**. The filters are **All**, **Persi tasks**,
   **Persi app** and **Other apps**.
5. Open a row to see its processes and what you can do about it.

The bars on top split the whole machine into Persi tasks, the Persi app, other apps and system, and
free. Below them is the peak of each minute in the last hour. A gap means there were no readings.

A row in the meter's details can say **The agent is idle. Processes it started are still running.**
The turn ended and left something behind, such as a development server.

If the computer has several Persi accounts or other users, they appear as rows of their own.

## Stop what you do not need

Open the row of a thread. Persi asks you before it stops or closes anything.

| Action             | What happens                                                              |
| ------------------ | ------------------------------------------------------------------------- |
| **Stop thread**    | Its current turn ends now. The thread and its files stay                  |
| **Close preview**  | Its memory is freed. The thread keeps running                             |
| **Pause preview**  | It stops drawing but keeps its memory. **Resume preview** starts it again |
| **Close terminal** | Whatever runs in that terminal stops                                      |
| **Open thread**    | Shows the thread, so you can look before you stop anything                |

A row can also point out a waste: **Hidden preview tab still drawing** means a web page nobody looks
at keeps the processor busy. Pause or close it.

Persi stops only work it started for a thread. Quit other apps and system processes yourself.

## Watch it live

Choose **Live Processes** in the sidebar for every process, updated as you watch.

- Pick a machine at the top.
- **By work** groups processes under projects, chats, the personal assistant, the Persi app, other
  apps and the system. It names what uses the most processor right now.
- Below it are Persi's own server and the processes it started, with their use over the last 5, 15
  or 30 minutes or the last hour.
- **INT** asks one of those processes to stop. **KILL** ends it at once, asks you first, and can
  lose its unsaved work. Try **Stop thread** before you use either.

## See the AI accounts on each machine

**Hosts & capacity** is below **Machine resources** on **Overview**. It lists the AI accounts signed
in on each connected computer and the usage each one last reported.

## Limits

- The machine must be connected. A machine with an older Persi, or one where your connection may not
  read diagnostics, shows no numbers.
- Only a person whose connection may manage that machine can stop things here. An agent cannot.
- The meter updates every 5 seconds and the full table every 2. Both slow down to every 15 seconds
  in low power mode, while the screen is locked, or when the computer is too hot.
- A process that starts and ends between two readings can be missed.
- Memory numbers do not mean the same on every system. On a Mac they follow **Activity Monitor**. Do
  not compare a Mac's number with one from Linux or Windows.
- Persi inside WSL on Windows does not report processes.
- On a Linux server, Persi can also hold agents to a memory limit. See
  [When agents run out of memory](./linux-worker.md#when-agents-run-out-of-memory).
