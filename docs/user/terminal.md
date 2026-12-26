# Terminal

Run your own commands next to an agent, on the machine the thread uses. On web and desktop, press
`Cmd+J` on macOS or `Ctrl+J` on Windows and Linux to open or close the terminal.

These shortcuts work while the terminal is focused:

| Press                           | To                         |
| ------------------------------- | -------------------------- |
| `Cmd+D` or `Ctrl+D`             | Split it horizontally      |
| `Cmd+Shift+D` or `Ctrl+Shift+D` | Split it vertically        |
| `Cmd+N` or `Ctrl+N`             | Open a new terminal        |
| `Cmd+W` or `Ctrl+W`             | Close the focused terminal |

You can change them in **Settings → App → Keybindings**.

## Terminal history

Each terminal keeps up to 5,000 lines and 8 MiB of scrollback on its environment
server. Persi removes the oldest output when either limit is reached. A long
line can be shortened at the start. New terminal output is not truncated.

These limits apply when you reconnect and when Persi restores saved terminal
history. A client can show less scrollback than the server keeps.
