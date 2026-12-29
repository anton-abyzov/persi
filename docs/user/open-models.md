# Open models

Run DeepSeek, Kimi, GLM or any model on OpenRouter in Persi with your own API key, or a model on
your own computer with Ollama or LM Studio. The thread runs Claude Code, so you keep its tools,
skills and approvals. The vendor bills your key, and a local model needs no key.

## What you can add

| Service    | You need                       | Who bills you                       | Model it starts with              |
| ---------- | ------------------------------ | ----------------------------------- | --------------------------------- |
| DeepSeek   | [An API key][deepseek-key]     | DeepSeek, per use                   | `deepseek-flash`                  |
| Kimi       | [An API key][kimi-key]         | Moonshot, per use                   | `kimi-k3`                         |
| Z.ai GLM   | [An API key][zai-key]          | Z.ai, per use                       | `glm-5.4`                         |
| OpenRouter | [An API key][openrouter-key]   | OpenRouter, per use                 | One it suggests, or one you check |
| Ollama     | Ollama running with a model    | Nobody, if it runs on your computer | The first one it lists            |
| LM Studio  | LM Studio running with a model | Nobody                              | The first one it lists            |

Persi does not sell or resell model access. These threads do not use your Claude plan. With Z.ai,
Claude Code also uses `glm-5.3-flash` for small background work, such as titles.

[deepseek-key]: https://platform.deepseek.com/api_keys
[kimi-key]: https://platform.kimi.ai/console/api-keys
[zai-key]: https://z.ai/manage-apikey/apikey-list
[openrouter-key]: https://openrouter.ai/settings/keys

## Add a model with your API key

Claude Code must be installed on the machine that runs your threads.

1. Open **Settings > Providers** and choose that machine.
2. Press **Add provider**. Under **API keys and local models**, choose the service.
3. Paste your key in **API key**. **Get a key** opens the vendor's page.
4. Under **Models**, check the ones you want. One may be checked for you. The one marked **Default**
   runs new threads, and **Make default** changes it. If a model is missing, type its ID in **Custom
   model ID** and press **Add**.
5. Press **Add model**.
6. Open a thread and choose the model in the model picker. It carries the label **Your key**.

You can also start from **Add open model**, in the model picker or in **Settings > Models >
Tracks**.

Persi checks a DeepSeek, Kimi or OpenRouter key while you add it. Z.ai has no public model list, so
a wrong Z.ai key shows only on your first message. The OpenRouter list shows prices and leaves out
models that cannot use tools.

## Add a model on your computer

1. Start Ollama or LM Studio on the machine that runs your threads, with at least one model.
2. Open **Settings > Providers > Add provider** and choose **Ollama** or **LM Studio**.
3. If it does not use its usual address, open **Address (optional)** and type yours. The usual ones
   are `http://localhost:11434` for Ollama and `http://localhost:1234` for LM Studio.
4. The first model is checked for you. Check the ones you want, or uncheck all of them to use every
   model it lists.
5. Press **Add model**. In the model picker these models carry the label **Local**.

If you see **No models found at** and an address, start the app there, or correct
`ANTHROPIC_BASE_URL` under the provider's **Environment variables**.

## Use it for everyday work

Persi does not pick an open model by itself. It runs in a thread you switch to it, or on a track
where you put it. Add it to the **Daily** or **Complex** track in **Settings > Models > Tracks**, or
in a project's settings. The **Review** track does not take open models.

You can switch a thread to an open model and back. When the service changes, for example from Claude
to DeepSeek, Persi starts a new session with [selected
history](./portable-handoffs.md#context-in-portable-handoffs) from the thread.

## What leaves your computer

- **With a key:** your messages, and the files and command output the agent reads, go from the
  machine that runs the thread straight to the service you chose.
- **With Ollama or LM Studio:** the model requests go to the address you set. With the usual address
  and a model that runs on that machine, they stay there. The agent's tools can still use the
  internet.
- **With an Ollama cloud model:** Ollama sends the requests on to its own servers and can bill you.
  Persi still shows the label **Local**. See [Ollama's cloud page](https://docs.ollama.com/cloud).
- **Your key** is kept in a file on that machine. On Mac and Linux, only your user account can read
  it. Persi does not copy it to your other machines, and Settings shows it hidden. Commands, hooks
  and local MCP servers that Claude Code starts do not receive it.
- **Your Claude sign-in** is not sent to the other service.

## Limits

- **Desktop app or browser only.** You add these models there. The phone apps can then use them.
- **Pay per use only.** A vendor's monthly coding plan is not supported here.
- **A key in your Claude settings blocks it.** If `~/.claude/settings.json` sets
  `ANTHROPIC_AUTH_TOKEN` under `env`, the provider shows an error that names the file. Remove that
  line. Persi does not check a project's own `.claude/settings.json`, so do not set it there either.
- **No plan limits to show.** Persi can read the balance left on a DeepSeek key. For the other
  services, look at the vendor's page.
- **Results depend on the model.** Try a new one on a small task first.
- **Only these six are ready to add.** For another service that works with Claude Code, set up a
  Claude provider by hand, as in [OpenRouter](./providers-claude.md#openrouter). The rules on this
  page do not apply to it.
- **Another agent for a local model.** To use one with OpenCode instead of Claude Code, see
  [OpenCode](./providers-opencode.md).
