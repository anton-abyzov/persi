# Muse Code

Use Meta's Muse models for agent threads in Persi, with your Muse Code subscription or a Meta API
key. Meta bills you, not Persi. Muse Code is marked **Preview** in the app.

## Set it up

1. Open **Settings > Providers** and choose the machine that runs your threads.
2. Press **Add provider** and choose **Muse Code**.
3. Check the name, press **Next**, then **Add instance**.
4. Open the new provider. If Muse Code is not installed, press **Run in terminal** to run Meta's
   installer. You can also follow [Meta's instructions](https://dev.meta.ai/docs/muse-code).
5. Press **Sign in with Meta** and finish the sign-in. You can also run `muse login` in a terminal
   there.
6. Check [Contributor mode](#check-contributor-mode-before-private-work), below.
7. Choose a Muse model in a thread's model picker.

If the page says the model list is not on this machine yet, press **Check again**. If Muse Code is
installed in an unusual place, set **Binary Path** under **Runtime**. If it says you are signed in
without a subscription, activate a plan with Meta and press **Check again**.

## Check Contributor mode before private work

With a Muse Code subscription, **Contributor mode** is on by default. Meta can then use your
prompts, code and files to train its models. To turn it off:

1. Run `muse` in a terminal on the machine that runs your threads.
2. Type `/settings`. Under **Model**, turn **Contributor mode** off.

Meta gives you less usage with this mode off. Muse Code keeps the setting on each computer, so
repeat this on every machine. Meta explains it under
[Subscriptions](https://dev.meta.ai/docs/muse-code/subscriptions).

## Who pays

| You use                | Billing                                                          |
| ---------------------- | ---------------------------------------------------------------- |
| Muse Code subscription | A monthly price to Meta, with a five-hour and a weekly allowance |
| Meta API key           | Meta bills each use. Paste the key in **Meta API key**           |

A key wins over the sign-in, so with a key in place your subscription is not used. Persi then does
not move a thread to Muse Code by itself, because each use costs money.

**Muse Wonder Full** needs the Power Usage or Maximum Usage plan. It is a model of its own, not Muse
Wonder with more reasoning. It is not available with an API key.

The models come from your own account. Persi shows a model only when Muse Code lists it for you.

## What works

- Threads with live text, reasoning summaries and command output. You can stop a turn, and a thread
  continues after a reconnect.
- The models and reasoning levels of your account.
- Two permission modes. **Supervised** keeps Muse Code's sandbox on and shows you its approval
  requests. **Full access** asks nothing and turns the sandbox off, where your version of Muse Code
  allows that.
- Commit messages, pull request text, branch names and thread titles. With an API key these go
  through the Meta API and are billed by use.
- Projects with other approved folders, in both permission modes.
- The thread's MCP servers, when your version of Muse Code supports them. Older versions run without
  them.

## Let Muse Code use a project's skills

Muse Code loads skills, rules and hooks from a project folder only when you trust that folder. In
Persi this list is empty at first, and Settings does not show it. Add your folders by hand on the
machine that runs the thread. The file is normally `~/.specwithcode/userdata/settings.json`. Find
your Muse Code entry and add `trustedWorkspaceRoots` to its `config`:

```json
{
  "providerInstances": {
    "muse": {
      "config": { "trustedWorkspaceRoots": ["/path/to/your/projects"] }
    }
  }
}
```

Your entry is named after its **Instance ID**, which is `muse` for the first one. Keep everything
else in the file. Each folder needs its full path, and the folders inside it are trusted too. Trust
only code you know, because hooks can run commands. [Skills](./skills.md) covers the rest.

## Limits

- **Pictures** are not shown to the model. Muse Code gets the path of the saved file and can try to
  open it with its own tools.
- **Question cards** do not work. Muse Code asks in the chat instead.
- **Going back to an earlier point** in the conversation and **Compact context** are not available.
- **Persi does not update Muse Code.** Update it with Meta's own tools.
- **What Meta receives:** your messages, and the files and command output the agent reads, go from
  that machine to Meta.

At a usage limit, Persi can continue the thread on another provider. [When Persi counts a plan as
having room](./usage-subscriptions.md#when-persi-counts-a-plan-as-having-room) explains which ones.
