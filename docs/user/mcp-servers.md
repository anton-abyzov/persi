# Connect tools with MCP servers

An MCP server gives your agents a new tool, such as your Linear issues, Notion pages or Sentry
errors. Add it once in Persi, and choose which AI tools and which of your computers get it. You see
every file change before it is saved, and you can undo it.

This page is about tools for your agents. To let another agent use Persi, see
[Outside agents](./outside-agents.md).

## Add a server

1. Open **Settings > Integrations > MCP servers**. Choose the computer at the top of the page if you
   have more than one.
2. Under **Add a server**, press **Add** beside a name in **Popular servers**. For any other server,
   paste what its setup page gives you and press **Add** below the box. That can be a web address, a
   command such as `npx …`, a `claude mcp add` or `codex mcp add` line, or a settings block.
3. Check the name and the address. If the server needs a key, paste it into its field.
4. Under **Which AI tools get it**, untick the ones that should not have it.
5. Under **Also add on**, tick your other computers if you want it there too.
6. Press **Review** and read what changes on each computer. Then press the button that starts with
   **Save on** and names the computers.

**Popular servers** has Higgsfield, GitHub, Linear, Notion, Sentry and Context7. **Show all** adds
Figma. GitHub needs a personal access token. Context7 needs no sign-in. For the others you
[sign in](#sign-in) in the browser after you add them.

You do not need a server for what Persi already has. **Built into Persi**, on the same page, shows
if Chrome, computer use, the in-app browser and simulators are ready. If a server overlaps with one
of them, the app says so before you add it.

## Sign in

Adding a server does not sign you in. Each AI tool signs in on its own, on each computer.

1. On the server's row, press **Check sign-in**. Persi asks Claude Code and Codex.
2. Beside a tool that says **Sign-in needed**, press **Sign in**.
3. When **Approval link ready** appears, check the address and press **Open link**. Approve in your
   browser.
4. If the page after that does not load, copy its address, paste it into the card and press
   **Send**. This is normal when you sign in for another computer.

For the other tools, open **Sign in once** on the row. It has the command to run, or says what to
type:

| Tool            | What to do                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------ |
| **Gemini CLI**  | Type `/mcp auth <name>` in Gemini CLI                                                            |
| **Copilot CLI** | Type `/mcp auth <name>` in Copilot CLI, or follow the prompt when a thread first uses the server |
| **OpenCode**    | Run `opencode mcp auth <name>` in a terminal                                                     |

A server that runs as a program on your computer has no sign-in step here.

## Which threads get it

A thread gets the server when the tool it runs on was ticked, in every project on that computer.
Grok Build threads use Claude Code's list, or Cursor's list when Grok Build runs on a Cursor
account. Threads on another computer use that computer's list. For Antigravity, the switch
**Load my Antigravity MCP servers** in **Settings > Providers > Antigravity** must be on. It is on
by default.

Tools read their list when they start. For a thread that is already open, choose **Restart agent
session** in the command palette. The conversation stays.

Servers you set up earlier in Claude Code, Codex or another tool are in the list too. You do not
have to add them again. **Compare by AI tool** shows which tool has which server.

### Only for one project

1. Open **Project settings** and choose **Environment**.
2. Under **Persi-managed connections**, press **New connection** and enter a name. Put the program
   alone in **Executable command**, for example `npx`, and each argument on its own line in
   **Arguments (one per line)**. This works with a program on the computer, not with a web address.
3. If the program needs a key, enter only the name of the environment variable that holds it.
4. Press **Save connection**. This only stores it. **Check and discover tools** then starts the
   program with those variables, before you pick any tool, so press it only for a program you trust.
5. Tick the tools that agents may use and press **Save connection** again.

Agents in this project can then use them, and other projects cannot. Each call follows the thread's
normal approval. **Revoke connection** takes the access away.

Servers that a repository brings along, for example in `.mcp.json`, are listed on the same page.
Persi shows them and does not edit them.

### Connectors from claude.ai

Claude Code also gets the connectors of the claude.ai account it is signed in to. Press **Check
connectors** at the bottom of **MCP servers** to see them, and which ones still need a sign-in. Look
there first, so you do not add the same server twice. You add and remove connectors on claude.ai.

## Turn off or remove a server

1. Find it under **Your servers on** followed by the computer's name.
2. Press **Turn off** to keep it for later, or **Remove** to delete it.
3. Read the change and press **Save**. **Undo** is beside each result.

This applies to every tool on that computer that has it from your own settings. To change only one
tool, open **Compare by AI tool** and click its status. A server that comes from a plugin, a project
folder or claude.ai has to be changed there.

Removing a server here does not end the sign-in at the service. Do that in your account there.

## Where your data goes

- For a server with a web address, the AI tool on your computer sends each request to that address,
  not through Persi's servers. The answer goes to the model the thread uses.
- A key you paste is written to the settings file of each tool you ticked, on each computer you
  ticked. The review hides it, but the file holds it as text.
- A server that is a program runs with your user account's rights. Add only programs you trust.
- The service may charge you. Higgsfield uses your credits there, and Figma's limits depend on your
  plan. What a tool returns also counts toward your model usage.

## Limits

- **Web and desktop only.** You cannot add servers in the iPhone and Android apps.
- **No SSE servers.** Persi adds web addresses that use streamable HTTP. Ask the vendor for that
  address.
- **You can tick these tools:** Codex and Claude Code, and, if they are installed on that computer,
  Gemini CLI, Copilot CLI, Cursor, OpenCode, Antigravity, Windsurf and Claude Desktop. The last two
  have no Persi threads, so they use the server only in their own apps. Claude Desktop takes
  programs only, not web addresses.
- **A second account with its own home folder** keeps its own list, which this page does not show.
- **Gemini CLI hides servers in folders it does not trust.** For its threads, Persi trusts the
  project's main folder unless you refused it. A thread in its own folder does not get this.
- **Figma accepts only the AI tools on its own list**, such as Claude Code and Cursor.
- **A project whose checkout you do not trust** starts Claude without your own servers. The switch
  is **Trust this checkout's agent settings** in **Settings > Projects > Project**.
- **An offline computer is skipped.** Add the server again when it is back.

The [reference for connections](../connections-library.md) has every state, file and rule.
