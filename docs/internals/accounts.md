# Accounts side by side

The desktop app holds up to five Persi accounts at once. Each one is a process of its own.

- **Hub.** The process people start. It is the main account (`main`), keeps the home and profile the app always had, and owns what exists once per computer: updates, tray, URL scheme, global shortcuts, capture, Quick ask, installed pages, the WSL backend.
- **Extra account.** A second process of the same app with the home `<home>/accounts/<id>` and its Chromium profile in `<that home>/electron`. The hub starts it with an IPC pipe. It has its own sign-in file, local server, port, database and settings, because it is a separate process with separate folders.

With one account no extra process runs.

## Where things are

| Part                                                              | File                                           |
| ----------------------------------------------------------------- | ---------------------------------------------- |
| Paths, ids and the process marker, shared with the server         | `packages/shared/src/accountHomes.ts`          |
| Rules of the account list, without I/O                            | `apps/desktop/src/accounts/accountEntries.ts`  |
| Starting, switching, stopping and restarting processes            | `apps/desktop/src/accounts/AccountHub.ts`      |
| Messages over the pipe                                            | `apps/desktop/src/accounts/hubProtocol.ts`     |
| The extra account's end of the pipe                               | `apps/desktop/src/accounts/AccountChild.ts`    |
| Electron wiring for both                                          | `apps/desktop/src/accounts/DesktopAccounts.ts` |
| Whether this process is the hub, and whether its windows may show | `apps/desktop/src/accounts/accountRole.ts`     |
| What a window can ask for                                         | `packages/contracts/src/desktopAccounts.ts`    |

## Rules

- An entry belongs to the first account that signs in to it, for good. A window asks `claim` before it uses a sign-in; any answer but `ok` signs it out. Tokens never move between entries.
- A process with `STUDIO_ACCOUNT_ID` starts only on that account's home and with the hub's pipe. Anything else would open the main account's data, so it exits.
- What an extra account's process starts inherits its `STUDIO_HOME` and `STUDIO_ACCOUNT_HUB_ENV`, the hub's own values. A launch with that home but no `STUDIO_ACCOUNT_ID` (a browser opened from the account handing back a link) puts the hub's values back and runs as the main account, so the link reaches the hub. Without the record it exits.
- Never call `window.show()` on an app window directly. `ElectronWindow.reveal` asks the hub for a switch while another account is on screen.
- A feature that can exist only once on a computer checks `isExtraAccount`.
- Every process an extra account's server starts inherits `SPECWEAVE_STUDIO_HOME_ID`. A job that ends processes or deletes shared files must leave other homes alone.
- When the hub goes away the pipe closes and the extra processes quit, with a hard exit after 10 seconds.
- No extra account starts beside a main server whose `server-runtime.json` lacks `accountHomes` (`ACCOUNT_HOMES_SUPPORT`): an older background service's cleanup does not know other homes. The hub asks before every start (`othersAllowed`), answers `service-outdated` to a switch or "Add account", publishes `othersBlocked` for the menu, and asks again every 15 seconds until the updated service lets the signed-in accounts start. Until startup has attached to a server the answer is no as well.
- A quit the person asks for in an extra account (menu, Cmd+Q, Dock) stops every account. A quit the process starts itself (failed start, signal, second copy) calls `markOwnQuit` and ends only that account.
- The hub starts an account's server again only after the old one has let go of its database (`database-owner.json`).
- Folder cleanup keeps what another account uses: the chat worktree sweep, clone cleanup and `worktree owners --path` read every home's `live-paths` file, and keep the folder while one cannot be read. The file is written at stop too.
- An extra account's window gets `extraAccount` in its state and shows Tailscale Serve and the WSL backend as the first account's; the desktop app refuses those changes there too.

The accounts of one OS user can read each other's files, as any program of that user can. This separates one person's accounts. Two people need two OS users.
