# GitHub Copilot, Grok Build and Gemini CLI

Use your GitHub Copilot plan, your Grok account or Google's Gemini models for agent threads in
Persi. Each one runs its maker's own agent, with your own account. That company bills you, not
Persi.

| Agent          | Who pays                                                                                 |
| -------------- | ---------------------------------------------------------------------------------------- |
| GitHub Copilot | Your Copilot plan and its AI credits. GitHub bills extra use if you allow it             |
| Grok Build     | Your Grok account, or an xAI API key that xAI bills per use                              |
| Gemini CLI     | A Google API key or Google Cloud project, billed by use, or a Gemini Code Assist licence |

Add each agent on the machine that runs your threads. In **Settings > Providers**, choose that
machine first. Your messages, and the files and command output an agent reads, go from there to its
maker's service.

## GitHub Copilot

1. Open **Settings > Providers > Add provider** and choose **ACP Registry**.
2. On **GitHub Copilot**, press **Add**. Check the name and press **Continue to sign-in**.
3. Under **GitHub host**, keep **github.com**, unless your company signs in at its own GHE.com
   address. For that, choose **Other enterprise host**.
4. Start the sign-in and press **Copy code**. Press **Open browser** if the page is not open yet.
5. Enter the code on GitHub and approve.
6. Choose a Copilot model in a thread's model picker.

This works for a remote machine too. The browser opens in front of you, and the sign-in stays on the
machine that runs Copilot. If the code expires, start the sign-in again.

**If it asks for an install.** Copilot needs Node.js, and sign-in needs Copilot CLI 1.0.95 or newer.
Persi shows **Install Node.js** or **Install / update agent** when one is missing.

**Two GitHub accounts.** Open **Add provider > ACP Registry** again and press **Add another GitHub
account**. Each account has its own sign-in. A Copilot without its own sign-in uses the account that
was active in the GitHub CLI on that machine when it first ran.

**Models.** The picker shows what Copilot lists for your account. If you see only **Default**,
Copilot sent no list and chooses for you. Check that it uses the right account. Copilot Free and
Copilot Student always choose the model automatically. On another plan, open the provider's
**Models**, press **Add custom model** and type the exact ID. Persi sends it as typed and does not
check it, and your plan or company can refuse it.

**Usage.** To show your Copilot allowance under **Usage > Limits**, sign in to the GitHub CLI on
that machine with the same account. This works for github.com accounts only. GitHub explains credits
in [Copilot billing][copilot-billing]. A Copilot or Gemini quota shown from a [usage
hub](./usage.md#connect-a-cliproxyapi-hub) is not a sign-in. You still add the agent here.

[copilot-billing]: https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing

**Your own Copilot install.** In **ACP Registry**, open **More agents** and choose **Local ACP
command**. The executable is `copilot`, with the arguments `--acp`, `--stdio` and
`--no-auto-update`, each in its own row. To sign in, run `copilot login --device-code` in a terminal
on that machine.

## Grok Build

1. Open **Settings > Providers > Add provider** and choose **Grok Build**.
2. Press **Next** twice, then **Add instance**.
3. Open the new provider. If Grok is not installed, press **Run in terminal** to run xAI's
   installer.
4. Press **Sign in with Grok** and finish in the browser.
5. Choose a Grok model in a thread's model picker.

On a machine without a screen, run `grok login --device-auth` in a terminal there. To pay by use
instead, add `XAI_API_KEY` under the provider's **Environment variables** and leave it marked
**Sensitive, stored separately**.

The models and reasoning levels come from the Grok CLI. It has three permission modes:
**Supervised**, **Auto** and **Full access**.

If you do not want to install the CLI yourself, the first step also offers **Grok Build** as a
registry agent, which Persi installs for you. It runs threads, but cannot write commit messages,
pull request text, branch names or thread titles. Both use the same Grok sign-in on that machine, so
it is not a way to add a second account.

If your Grok models come with a Cursor account, use [Grok Build with a Cursor account](./cursor.md)
instead. It has its own sign-in and usage.

## Gemini CLI

Google no longer lets personal Google accounts use Gemini CLI, whether free, Google AI Pro or Ultra.
For those, use [Antigravity](./providers-antigravity.md). Gemini CLI needs one of these:

- **A Gemini API key** from [Google AI Studio](https://aistudio.google.com/apikey). Google bills its
  project by use.
- **Vertex AI**, billed to your Google Cloud project.
- **A Gemini Code Assist Standard or Enterprise licence**, with **Log in with Google**.

1. Open **Settings > Providers > Add provider** and choose **ACP Registry**.
2. On **Gemini CLI**, press **Add**. Check the name and press **Continue to sign-in**.
3. Choose the sign-in method and finish it. For an API key, paste the key and press **Connect**.
4. Choose a Gemini model in a thread's model picker.

The picker also lists Gemini 4 models that Gemini CLI leaves out of its own list, such as **Gemini 4
Argon**. A model in the list is not a promise: your account, project and region decide whether it
runs.

### Use Vertex AI or Google Cloud credits

1. In Google Cloud, enable the Vertex AI API (`aiplatform.googleapis.com`) on your project.
2. On the machine that runs the agent, run `gcloud auth application-default login`.
3. In the Gemini CLI provider, under **Runtime**, set **Authentication method** to `vertex-ai`.
4. Under **Setup**, fill in **Vertex AI project** and **Vertex AI location**. Gemini 4 Argon needs
   the location `global`.
5. Under **Environment variables**, add `GOOGLE_GENAI_USE_VERTEXAI` with the value `true`.

Google Cloud credits can pay for this when they are on the billing account of that project. Check
**Billing > Credits** in the Google Cloud console first. A Gemini API key follows [other credit
rules](https://ai.google.dev/gemini-api/docs/billing).

## Limits

- **Desktop app or browser only.** You add these agents there. The phone apps can use their models.
- **Copilot, Gemini CLI and the Grok Build registry agent** cannot write commit messages, pull
  request text, branch names or thread titles. Choose another model for that under **Text
  generation** in **Settings > Models > Defaults**.
- **Projects with other approved folders** work with registry agents only in **Full access**,
  outside Plan mode. The Grok Build CLI cannot work in them.
- **Approvals depend on the agent.** Persi can show a request only when the agent sends one. Some
  Copilot versions before 1.0.105 [ran tools without
  asking](https://github.com/github/copilot-cli/issues/4537), so update an older one. Before you
  rely on **Supervised**, refuse one change in a test project. See [Permission
  modes](./permission-modes.md).
- **Gemini CLI is billed by use,** so Persi does not move a thread there at a usage limit unless you
  put it in the **Fallback order**. Its token count leaves out thinking tokens, so Google's bill can
  be higher than Persi's estimate.
- **Registry agents do not update by themselves.** Use **Agent installation** on the provider's
  page.

[ACP providers](./providers-acp.md) covers other registry agents, sign-out and old sessions.
