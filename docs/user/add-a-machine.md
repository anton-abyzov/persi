# Add a machine

In **Settings > Machines**, the app connection and agent access have separate controls.
In this example Work Laptop sends work to Studio Mac.

| What you want                                       | What to choose                                                                                                | What changes                                                                                 |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Open Studio Mac in the app on Work Laptop           | On Work Laptop, choose **Connect app** on Studio Mac’s card. If asked, approve the device code on Studio Mac. | The app can open Studio Mac with the permissions granted there. Agent access stays the same. |
| Let agents on Work Laptop run threads on Studio Mac | On Studio Mac, choose **Allow…** on Work Laptop’s card and review the confirmation.                           | Work Laptop can send work to Studio Mac. Check the returned level and renewal or end date.   |
| Request access from Work Laptop                     | On Work Laptop, choose **Ask Studio Mac**.                                                                    | Studio Mac gets a request when it checks in. The request grants nothing.                     |

**One way** under **Agent access** is a complete setup. It describes where agents can start work.
An app session can have other rights, including the ability to manage access. A device approval,
a management key and an agent grant are separate. Review the permissions before approving.

To only open a computer from your phone, a browser or another desktop app, you do not need this
page. Turn on [Persi remote access](./remote-access.md#remote-access-through-persi) on that computer
instead. For a phone, see
[Connect an iPhone to your computers](./phone.md#connect-an-iphone-to-your-computers) or
[Persi on your phone](./phone.md).

## Allow one of your machines

You need the installed desktop app on the computer that will do the work, and the same Persi account
on both.

**Before you pair: a saved OpenAI key is shared without asking.** If the computer that will do the
work holds an OpenAI key for [live voice](./phone.md#talk-live-with-gpt-live), the other computer can
copy it as soon as the two are paired. A newer key, or a newer removal, also replaces or deletes the
key on the computer that sends work. Access in one direction is enough, and **Add** alone counts, even
if you never choose **Allow**. Other secrets ask first, so this is the exception. If either computer
has ever held such a key, read [what pairing does to it](#the-openai-key-for-live-voice) before you
choose **Allow**, **Add** or **Add machine**, or run `persi fleet add`.

1. On the computer that will do the work (Studio Mac), open **Settings > Machines**.
2. Find **Let another of your machines run work here**. If it is folded, choose **Show**.
3. If the card asks for it, choose **Sign in to Persi**, or turn on **Persi remote access** for this
   machine.
4. Choose the machine that will send work (Work Laptop). A machine that is **not answering right
   now** cannot be chosen: open Persi there, then choose **Check again**.
5. Under **Most its work may do**, choose the most access its threads may have here. These are the
   same choices as in a chat. The default is **Full access**.
6. Read what the card says it gives, then choose **Allow Work Laptop** and confirm.
7. If a code appears on one of the two machines, type it on the other one. You are asked for this
   once.

Agents on Work Laptop can now pick Studio Mac. Keep Persi open on Studio Mac: while it sleeps or the
app is closed, it shows as not answering.

Any work access from Studio Mac to Work Laptop stays as it was. To add it, open Work Laptop’s
settings and separately allow Studio Mac. An optional app connection link under **Set up and repair**
lets the other app open this machine with the permissions described there.

You can also start from the sending machine when it already has a full access connection to the
other one. If either machine has ever held an OpenAI key for live voice, first read
[what pairing does to it](#the-openai-key-for-live-voice). Then choose **Set up…** on that
machine's card, then **Add** and **Allow**.

**Before you make or use a join line**, check the machine names and the limits in the confirmation.
A management key lets Work Laptop manage Studio Mac. Pairing can give Work Laptop access to every
project and sign-in on Studio Mac and clear an end date. Persi can treat a shared machine as yours,
so it can forward work from another machine and may be able to manage schedules. Creating a new
invitation lifts a previous stop. Old sessions stay revoked. Check **Agent access** on the card
to see whether agents can start work. Cancel if you want to keep the limits.

### Change or extend the access

Once Studio Mac allows Work Laptop, its card on Work Laptop has the access on the line "Work Laptop
can start work on Studio Mac".

- **Change it.** Pick another access in that list, then choose **Change access**. Nothing changes
  until you do.
- **Extend it.** When the access does not renew by itself, the line shows the day it ends. Choose
  **Extend** to see what it does, then **Extend now**. It starts a new term from that moment at the
  same access. Studio Mac sets the length, normally 30 days. The new term replaces the time left and
  does not add to it. Nobody has to approve it on Studio Mac, and work already running there
  continues. The result shows the new end and the one it replaced. Studio Mac takes one change a
  minute. Screen sharing and remote unlock have their own dates and do not change.
- **When it cannot be renewed from Work Laptop**, ask Studio Mac. See the next section.

You need **Manage access** on Work Laptop to change it. If a change does not take, the line says why
and shows the access still in force.

### Ask the other machine to allow this one

Access that does not renew by itself lasts 30 days. In its last week Work Laptop shows a notice, with
**Extend** when its own key to Studio Mac still works, or **Ask Studio Mac** when it does not. There
is no code to look for on Studio Mac.

1. On Work Laptop, open **Settings > Machines**. On Studio Mac's card, on the line "Work Laptop can't
   start work on Studio Mac", choose **Ask Studio Mac**.
2. On Studio Mac, a notice says "Work Laptop asks to start work on Studio Mac". Choose **Allow…** and confirm.
   The request can take a minute to arrive.

The request itself gives no access: only **Allow…** on Studio Mac does. It ends after a day. **Not
now** hides requests from that machine for an hour, and Work Laptop then says so.

If there is no **Ask** button or the request remains unread, open **Settings > Machines** on
Studio Mac and choose **Allow…** on Work Laptop’s card. Older versions cannot display requests.
If the session has expired, review the new grant. A time limit alone cannot restart an expired session.

While a change is pending, its controls show progress. If Persi cannot confirm the result, refresh
the machines and check the named direction before trying again.

**Use a code from the terminal** is only for a machine without an app window. Make the code in that
machine's terminal with `persi auth pairing create --coordinator '<sending-machine-environment-id>'`.
It works once, for a few minutes, and only for the machine it was made for.

### What Allow gives

When access expires, review the previous work level before you allow it again. If Persi cannot
read the old level, it starts at **Supervised**. A new management pairing can remove
project, sign-in and time limits. The confirmation lists those limits. Choose **Cancel** to keep
them or **Remove limits and allow** to accept the broader grant.

- **Work.** The other machine's agents may start threads here, up to the access you chose, until you
  stop it.
- **A management key.** Persi can reuse an existing key. A new key lasts a year. It covers terminals, files, settings and sign-ins on this
  machine, plus access, updates and skills. So allow only a computer that is yours.
- **Every project and sign-in here.** Limits you set before for that machine are cleared.
- **Secret files ask first.** Each transfer of a secret file asks you, on the machine that asks for
  it.
- **The live voice key does not ask.** See the next section.

If the machine was added but allowing work failed, open **Settings > Machines** on the sending
machine, choose **Set up…** on the other one's card, then **Allow**.

### The OpenAI key for live voice

Your own paired computers share this key, and no setting turns that off. A computer marked
[Someone else's machine](#who-can-run-work-here) does not get it. About once a minute, a computer that
can manage another one asks it for its key. The newest change wins: a newer key replaces the older
one, and a newer removal deletes it. Persi never shows a saved key again, so keep your own copy of
each key before you pair.

- **To keep a key private,** remove it before you pair. In the desktop app on the computer that holds
  it, open **Settings > Persi > Persi**. Under **Live voice with OpenAI**, choose **Remove key**, then
  **Confirm removal**. Pair only when it says **No key saved on this machine**. Do not save the key
  there again while the two are paired.
- **A removal is copied too.** If the other computer has an older key of its own, Persi deletes that
  one soon after you pair. Wait until its settings also say **No key saved on this machine**, then save
  the key there again. If the first computer can manage this one too, it copies the key you save.
- **Removing a key after it was copied** may leave a copy behind, so check each computer.
- **A server without the desktop app** has no place to remove a key. If it holds one that must stay
  private, do not add that server.

## Give it a project and check it

Agents start work in a project folder on the other machine, so it needs a copy of the project.

1. On the sending machine, open the project and open the machine menu in the message box.
2. Choose **Add to another machine…** and follow
   [Copy a project to another machine](./moving-a-project.md).
3. In **Settings > Machines**, open **Set up and repair** on the machine's card, then choose
   **Check readiness**.
4. Fix what it names. **Machine basics** covers Git, Node.js, SpecWeave and the GitHub CLI.
   **Install tools** installs what is missing: see [Provision a machine](./provision-a-machine.md).
5. Sign in to the agents on that machine. Each machine keeps its own sign-ins.

In a new chat, choose the machine under **Run on**. To choose where a project's workers go by
default, open the project's settings and order the list under **Machines for workers**. It is tried
from top to bottom. A machine that is offline, has no copy of the project or does not allow the work
is skipped, and the coordinator says so. Without **This machine** in the list, nothing starts when
no other machine can take the work.

**GitHub.** If the readiness check finds no GitHub sign-in, **Sign in with a code instead** signs
that machine in with a one-time code. **Use this Mac's GitHub sign-in** copies yours, and is offered
only over Tailscale. See [GitHub](./source-control.md#github).

**Keep it running.** Work can start there only while Persi runs. Leave the desktop app open, or use
a [background service](./background-service.md).

### Open its terminal

Open **Set up and repair** on the machine's card and choose **Terminal**. It opens a shell in that
machine's home folder over the connection you already have. Your connection needs terminal access
there. **Close terminal** ends it.

### What is on a machine's card

A folded card shows the machine's name and status, how many projects it has and who can start work
where. The arrow opens it:

- **Agent access** lists the active direction first. A direction you have never enabled is optional.
  Expired or stopped access has a separate explanation. Check both machine names before choosing
  **Allow…**, **Stop**, **Change access** or **Extend**.
- **A screen line** while the machine is connected. It says whether you can view its screen and, if
  not, what is missing. See [Use your computer's screen](./shared-desktop.md#use-it).
- **Set up and repair**, closed at first: **Check readiness**, **Install tools** and **Terminal**,
  the address the machine was last reached at, and how many providers are signed in there.
- **Projects** on that machine.

The **…** menu at the top has **Rename…**, **Stop Work Laptop's workers on Studio Mac** and
**Remove machine**. It is the card's only menu.

### See it in this app and give it a name

- **Connect automatically**, under your other machines in **Settings > Machines**, connects this app
  to the machines that answer, so their projects show here. It changes no permissions and counts for
  this device only. When it is off, choose **Connect app** on a machine's card.
- **Rename…**, in the **…** menu of a machine's card, sets its name, chip letters, color and icon.

## Use one Persi on every machine

Each computer has its own personal assistant, also called Persi. One switch makes them one Persi:
the same memory, instructions, name and attached repositories on every machine you choose.

**Before you choose Allow in this list: a saved OpenAI key is copied without asking.** If two
computers are not paired yet, **Allow** pairs them. The other computer can then copy an OpenAI key
saved for [live voice](./phone.md#talk-live-with-gpt-live) on this one, and a newer key or removal here
replaces or deletes its own key. If either computer has ever held such a key, first read
[what pairing does to it](#the-openai-key-for-live-voice). If the computers are already paired,
check each one, because a copy may be there. **Add** in this list only adds a computer to the list,
and **Turn on** does not pair computers.

1. Open **Settings > Persi** and find **Use my Persi on** followed by this machine's name.
2. Turn it on. The app lists your other machines.
3. Under **Machines that join**, tick the ones you want.
4. If several of them already have their own Persi, choose which one to **Start from**. Its
   instructions, icon and repository list lead. Memory from every machine is kept.
5. Check the **Name**, then choose **Turn on**.

The switch is off until you turn it on, and an update never turns it on. A machine joins when it is
signed in to the same Persi account, its personal assistant is on, and the machines may already run
work for each other. When something is missing, its row offers **Add**, **Allow** or **Turn on**, or
tells you to turn it on in Settings on that machine.

- **Chats** started on one of these machines can be listed and opened on the others, and on phones
  you allowed.
- **Gmail, Calendar and Drive** access stays with each machine.
- **Routines** of the assistant run on one machine. Its row says **Runs the shared routines**.
- **To go back,** choose **Undo the merge on** followed by the machine's name. Each machine saves a
  copy before it joins. Undo puts memory and settings back, turns the switch off and changes no
  chat.

Another person's machine, a team or an agent can never turn it on. On a machine without a screen,
use `persi persi on`, `persi persi status`, `persi persi off` and `persi persi undo`.

## Who can run work here

The computer that does the work keeps the list and enforces it. Open **Settings > Machines > Who can
run work here** there. Each machine has a row with a summary, a time limit, **Stop** and **Limits**.

- **Time:** 1 hour, 1 day, 1 week or **Until I stop it**.
- **Who is it for:** **My machine** or **Someone else's machine**. A machine that joined with a join
  line starts as **My machine**, so change it here when it is not yours. Someone else's machine gets
  linked projects only, no routines and no sign-ins until you choose them, and its work cannot pass
  on to a further machine. It also does not get your live voice key, your GitHub sign-in, secret files
  in a folder copy or codes for your other machines, and it cannot change settings,
  use your Chrome or start a provider sign-in here. A machine
  that joined with a join line can still open a terminal and read files here, so send a join line
  only to someone you trust.
- **Projects:** **All projects**, **Chosen projects** or **Linked to it**, which means projects in a
  [shared project](./shared-projects.md) with that machine. Other projects are refused and hidden.
  Your own machine starts with all projects, any other machine with the linked ones. Your personal
  assistant's own project stays closed to all of them.
- **Sign-ins:** **All**, **Chosen** or **None**. With **None**, nothing can start.
- **Routines:** whether its agents may create, change, run and delete routines here. Off at first.
- **Messages:** whether its agents may message and stop threads this machine started itself. Off at
  first, so they can read those threads but message only the ones they started here. It is offered
  only for **My machine**. It never covers this machine's coordinator or a thread a third machine
  started, and changing, moving or deleting threads stays refused. Its agents cannot answer a
  thread's open questions, and a thread whose queue is held (for example by **Stop**) takes no
  message from them until someone continues it here. A thread that gets a message keeps its own access level and is not
  ended by **Stop**.
- **Access:** the most its threads may do. The sending machine
  [chooses it on its card](#change-or-extend-the-access); here you only see it.

**Stop** refuses new work at once. Threads it already started here stop after 2 minutes. Their
worktrees, changes and history stay. **Allow again** lets it back in. The **Allow…** button on a
machine's card asks how long, and starts at 1 week.

**Passing work on.** Between your own machines, work can go to a second machine and from there to a
third, no further. It may go straight back once to the machine that sent it, if that machine also
allows this one. Any other return to a machine it already passed through is refused.

## Stop or remove a machine

| To stop                              | Do this                                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| New work there, but keep your access | **Stop Work Laptop's workers on Studio Mac** in the **…** menu of its card. Work already running there continues |
| Another machine starting work here   | **Stop** under **Settings > Machines > Who can run work here**                                                   |
| Using it at all                      | **Remove machine**, see below                                                                                    |
| One app or phone seeing it           | **Settings > Machines > Advanced > Saved connections**, then **Remove from this device…**                        |
| Its public Persi address             | Turn off **Persi remote access** on that machine                                                                 |

### Remove a machine

On the machine that sends work, choose **Remove machine** in the **…** menu of the other machine's
card. In a terminal, run `persi fleet remove <name>`.

Persi first gives up its key and its permission on the other machine. Threads already running there
keep running. If that machine is off, it is still removed here, and Persi says what stays valid
there. Take that back later on the machine itself, in **Settings > Machines**: work under **Who can
run work here**, and the key under **Advanced**, in **Authorized clients**.

If both computers share your Persi, the removed one also leaves it. Each keeps its own copy of the
memory. It joins again only after you turn on **Use my Persi** there again.

On a phone, a machine that you connected with a QR code or link has **Remove machine** on its page.

If a project copy sent secret files there, Persi lists them with the time each was sent, so you can
replace the ones that machine should no longer hold.

## Another account, or no Connect

A machine on another Persi account, or one that cannot reach Persi, joins with a **join line**. The
line starts with `swc-machine-`. The machine that will do the work makes it, and the machine that
sends work uses it. In **Settings > Machines**, both halves are under **Another account, or no
Connect**. Choose **Show** to open it.

**A join line gives the whole computer:** every project, a terminal and your agents' sign-ins. Treat
it like a password. Use it between your own machines only. To let another person use this computer,
[share it](./share-a-computer.md) instead.

**A saved OpenAI key goes with it, without asking.** If the machine that makes the line holds an
OpenAI key for live voice, the main machine can copy it as soon as the line is added, before you
choose **Allow**. A newer key or removal there also replaces or deletes the main machine's own key. If
either machine has ever held such a key, read
[what pairing does to it](#the-openai-key-for-live-voice) before you make the line.

### Choose the route

- **Persi remote access** is enough. Only the machine that takes work has to turn it on.
- **Tailscale** is optional. It adds a direct private route between machines in one Tailscale
  network, and it is needed for the one-line installer. Persi remote access goes first, and the
  Tailscale route is the fallback.

#### Optional: Tailscale on both machines

1. Install Tailscale from [tailscale.com/download](https://tailscale.com/download) on both machines.
2. Sign in with the same Tailscale account on both. On Linux, run `sudo tailscale up` and open the
   link it prints.
3. In the [Tailscale admin console](https://login.tailscale.com/admin), check that **MagicDNS** and
   **HTTPS Certificates** are on, under **DNS**.
4. Under **Machines**, choose **Disable key expiry** for each machine. Otherwise Tailscale signs it
   out after some months.

Persi publishes the machine only inside your Tailscale network, never on the public internet.

### Make the line on the worker

Pick the row that matches the machine that will do the work.

| It has                            | Make the line with                                      |
| --------------------------------- | ------------------------------------------------------- |
| The desktop app                   | [The app](#in-the-app)                                  |
| Node.js, and no desktop app       | [npm](#with-npm)                                        |
| Nothing yet, on Mac or Linux      | [The one-line installer](#with-the-one-line-installer)  |
| A Linux server you set up by hand | [Linux worker](./linux-worker.md), then the npm command |

The line works for one sending machine only, so it asks which one. That machine shows its ID in
**Settings > Machines**, in the steps of **Add a machine**.

#### In the app

1. Open **Settings > Machines > Another account, or no Connect**.
2. Next to **Join one of your machines**, choose **Make a join line**.
3. If it shows **Link Persi first**, sign in and turn on **Persi remote access**. The message goes
   away by itself.
4. Under **Main machine**, choose the machine that will send work. If it is not listed, choose
   **Another machine** and paste its ID under **Main machine ID**.
5. Choose **Make the line**. Check who will manage this machine and which limits may change.
   Confirm only if you want to give that access, then choose **Copy**.

The app shows the line once. If you lose it, make a new one. **Revoke this line** turns it off.

#### With npm

You need Node.js 22.16 or later, 23.11 or later, or 24.10 or later.

1. Install Persi and start it. Leave this window open.

   ```bash
   npm i -g persi
   persi serve
   ```

2. In a second terminal window, make the line. Use the ID of the machine that will send work.

   ```bash
   persi fleet invite --coordinator '<main-machine-environment-id>' --label "Studio Mac"
   ```

3. To keep Persi running after you close the terminal, run `persi service install`. Run it again
   after you update the npm package.

`--via connect` or `--via tailscale` picks one route. Without it, the line carries every route that
works. If the desktop app already runs on this machine, skip `persi serve`: the command uses the
running app. A [1.5-minute video](https://www.youtube.com/watch?v=GFfnjNYcWrU) shows this path on an
older release.

#### With the one-line installer

It sets up Tailscale, installs Persi as a [background service](./background-service.md) and prints
the line. It always uses Tailscale.

```bash
curl -fsSL https://github.com/anton-abyzov/persi/releases/latest/download/install.sh | bash -s -- --join --coordinator '<main-machine-environment-id>'
```

It asks before it installs Tailscale, and the system asks for your password. If Persi already runs
on this machine, it installs nothing and uses that one. Options go after `--join`:

| Option         | What it does                                                 |
| -------------- | ------------------------------------------------------------ |
| `--yes`        | Installs Tailscale without asking                            |
| `--dry-run`    | Shows what it would do and changes nothing                   |
| `--standalone` | Installs the command-line build even next to the desktop app |
| `--version V`  | Installs version `V` instead of the newest                   |
| `--no-service` | Installs the command without the background service          |

### Add it on the main machine

1. On the machine that will send work, open **Settings > Machines > Another account, or no
   Connect**.
2. Paste the line under **Add a machine** and choose **Add machine**. Review the management key
   and confirm. A line with a Persi address works for one hour.
3. Check **Agent access** on the new card. To let agents start work there, choose **Set up…**,
   then **Allow**.

In a terminal, use `persi fleet add swc-machine-…`. `persi fleet list` shows every machine and the
route that works now. A main machine with an older Persi cannot read a line with a Persi address.
Update it, or make the line with `--via tailscale`.

You can look after a machine from the same terminal:

```bash
persi fleet room <machine> --version <X.Y.Z>     # is there disk space for that release?
persi fleet update <machine> --version <X.Y.Z>   # install that release there
persi fleet skills <machine> --skill <owner/repo/name> --version <X.Y.Z>   # install a skill
```

### With Connect only

Without Tailscale, two shortcuts are missing. **Connect automatically** does not pair your browser
with the new machine, so open it through its own Persi link. **Use this Mac's GitHub sign-in** is
not offered, so choose **Sign in with a code instead**. Work you send there runs as usual.

### Revoke a line

A line with a Persi address works once, within an hour, and the key it gives stays valid for a year.
A line that uses only Tailscale has no one-hour limit: it is itself a password for that year, so
delete it after you use it. `--ttl` on `fleet invite` sets another time, from 1 to 365 days.

To turn it off later, open **Settings > Machines > Advanced** on the machine that made it, find
**Authorized clients** and revoke **Fleet management (fleet invite)**. In a terminal, run the
`auth … revoke` command that `fleet invite` printed.

## When a machine moves

Moving to another network needs nothing, and work already running there continues. If the machine
gets a new Tailscale name, make a new line on it and add that line on the sending machine. The
machine keeps its name. Review any changes to access before confirming the new key.

## Add a Tailscale fallback for agents

Agents cannot reach a machine added over Persi alone while its Persi remote access is down. You can
save its Tailscale address for them without a new line.

1. Set up [Tailscale on both machines](#optional-tailscale-on-both-machines). The machine that does
   the work must already publish Persi there: on it, `tailscale serve status` shows its
   `https://….ts.net` address.
2. On the machine that sends work, check the address. This changes nothing.

   ```bash
   persi fleet add-address <machine> https://<name>.ts.net --check
   ```

3. Run the same command without `--check` to save it. `persi fleet remove-address <machine>` undoes
   it.

The address is saved only if it answers with the ID already saved for that machine, and no access
key is sent during the check. Persi goes first. Agents use the fallback for the work you already
allowed there: threads, copying files and projects, routines and the Chrome paired on that machine.
This keeps working while Persi remote access is off on that machine. To stop it, remove the address
or stop their access.

Browsers, phones, updates, thread moves, handoffs, project sync and **Settings > Machines** do not
use it, so that page and `persi fleet list` can still show the machine as unreachable. To give them
Tailscale too, add a new line.

## Projects in an umbrella folder

A project folder can hold several separate repositories and needs no Git remote of its own. When you
choose **Add to another machine…**, the app names the repositories inside, and checks that the other
machine can clone them. It can copy local changes and files outside Git next to those clones. Adding
a copy moves no chat.

The machine menu compares every repository in the folder, and says for example **3 of 7 repositories
differ**. See [What the machine menu says](./moving-a-project.md#what-the-machine-menu-says) and
[Keep checkouts up to date](./moving-a-project.md#keep-checkouts-up-to-date).

## Keep your provider accounts safe

Agents on each machine talk to their provider directly from that machine, with that machine's own
sign-in. Persi does not pool or share subscriptions.

- Use subscription sign-ins (Claude Pro or Max, ChatGPT) on machines you own, on a home or office
  connection. On a rented server we recommend API keys: sign-ins from data center addresses can get
  an account locked. See [Linux worker](./linux-worker.md#give-the-agents-api-keys). Persi does not
  enforce this.
- Machines signed in to one account share its limits. Agents on all of them use the limits up
  faster.
- Do not send one subscription through a shared proxy. See [security](../studio/security.md).
- Turn on two-factor sign-in for Tailscale if you use it.

## Troubleshooting

| You see                                                       | What to do                                                                                                                               |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| A machine shows **not answering**                             | Wake it, open Persi there, and check that **Persi remote access** is on. Then choose **Check again**.                                    |
| "Open the installed desktop app to set this up."              | The card does not work in a browser. Open the desktop app on that machine.                                                               |
| "Manage access required"                                      | This window cannot manage that machine. Use the app on the machine itself.                                                               |
| "This is not a machine invitation."                           | Part of the line is missing. Copy all of it, from `swc-machine-` to the end.                                                             |
| "Pairing is unavailable. Ask the server owner to renew…"      | The line expired or was revoked. Make a new one and add it again.                                                                        |
| "This machine is unavailable. Check its private connection…"  | The machine is off, asleep, signed out of Tailscale or not running Persi.                                                                |
| "No running Persi server found."                              | Open the desktop app there, or run `persi serve`, then make the line again.                                                              |
| "Tailscale is not installed on this machine."                 | [Set up Tailscale](#optional-tailscale-on-both-machines), or use **Persi remote access**.                                                |
| "This machine has no Tailscale name yet."                     | Turn on MagicDNS in the Tailscale admin console.                                                                                         |
| "Tailscale could not publish this machine on HTTPS port 443." | Turn on HTTPS Certificates in the Tailscale admin console.                                                                               |
| "HTTPS port 443 … is already used by another app"             | Choose another port under **Tailscale HTTPS** in **Settings > Machines**, or start Persi with `persi serve --tailscale-serve-port 8443`. |
| "Refused: this launch would loop back to a machine…"          | Start the work on a machine that is not on that path.                                                                                    |
| "Refused: … This launch would take … hops in total."          | Start a new thread on a machine that may start work on the destination directly.                                                         |
| "Project … on this machine is not linked to …"                | Add the project under **Projects** in **Who can run work here**, or link the two projects.                                               |
| "This machine lets … use only these sign-ins: …"              | Use one of those, or add yours under **Sign-ins** in **Who can run work here**.                                                          |

## Limits

- The one-button setup needs the desktop app on the machine that takes work. A server without a
  screen joins with a line.
- A machine that is off, asleep or not running Persi takes no work.
- A machine on an older Persi may not check the limits in **Who can run work here**. The sending
  machine says so. Update it.
- [Persi remote access](./remote-access.md#remote-access-through-persi) carries the connection
  through a Cloudflare tunnel. Tailscale, if you use it, is a separate service with its own account
  and terms.
- Agents on the other machine use the accounts and limits signed in there.
