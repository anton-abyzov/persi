# Thread lists on iPhone

Recent chats use local calendar days: Today, Yesterday, Previous 7 days (2–7), Previous 30 days (8–30), Older. Future timestamps count as Today. Empty groups stay hidden. The drawer initially shows eight chats and offers Show all for the retained thirty-chat window.

Project threads use the desktop's status, from `ThreadStatusEngine` in SWCSync, a port of `classifyCanonicalThreadStatus`. Three shared sources hold the contract:

- `packages/shared/src/threadStatusGroups.json`: the group order, headings and states. The phone writes the order down once, in `CanonicalThreadGroup.ordered`, and every list walks that constant. `ThreadStatusCasesTests` fails when it differs from the file.
- `packages/shared/src/threadStatusCases/`: `index.json` and the part files it lists, in order, hold wire shells and the state, group and failure time the desktop gives each listed thread. `ThreadStatusCasesTests` runs every scenario through the phone's decoder, listing rule and engine.
- `packages/shared/src/threadList.cases.json`: which threads are listed and their labels (see below).

The groups, in order: Needs you, Failed, Working, Waiting, Stopped, Planned & paused, Unknown & offline, Finished, not resolved, and Resolved. Empty groups stay hidden. Resolved stays folded behind its toggle, and a search opens it. Inside a group, pinned threads come first, then the latest activity.

Failed sits right below Needs you, so failures older than 7 days fold behind one "N older" line, as on the desktop. `FailedFold.section` decides what the list draws, and `ProjectOverviewView` draws only that:

- The Failed heading counts every failure, folded or not.
- Failures from the last 7 days are rows. A failure exactly 7 days old is still a row.
- The "N older" line sits right under the recent rows. It starts folded, and a tap opens or closes the older failures in place.
- When every failure is older, the group still shows its heading with the total and the "N older" line.
- A search shows every failure as a row, with no line.
- Folding the Failed group hides the line with its rows. The model supports this, but the iPhone draws no fold on the Failed heading, so only Resolved folds today.

A failure is dated as the desktop dates it (`failureTimeMs` and `failureTimeResolver` in `apps/web/src/studio/failedThreadFold.ts`, ported in `FailureTime`). The date is the failed run's end. A lead listed under Failed for a stalled subagent, whose own run did not fail, is dated by the latest activity anywhere under its stalled children. Only live subagents count there, never forks or threads put away. The date is never earlier than the row's activity time: creation, latest run request or latest user message. A stalled child the phone has not loaded leaves the lead undated, and an undated failure is never folded. Only Failed rows carry a date.

Resolved means exactly the Resolved state, everywhere. A settled time without an explicit Resolve is "Finished, not resolved": it stays listed and offers Resolve. A request made after Resolve, by the thread or by its subagent, makes it Needs you: it is counted, shown and offers Resolve. Only a Resolved thread is hidden from the wide list and the Watch, and only it offers Reopen. `ThreadSummary.isResolved` reads the state, so no list can disagree.

Every Needs-you count (the app badge, notification clearing, the project row's chip and the column header) equals the number of rows the Needs you group shows for the same threads. A failed run or a held queue alone adds nothing. A thread whose run sits on an unreachable machine still counts while its host says it needs you.

Status marks follow the state too. A recent chat marks needs you, working, waiting (an hourglass) and failed. Any other state is quiet and shows its unread dot. A surface that only tells working from not working counts working or waiting as working: the project row's spinner and its spoken "N working", the chat's "N agents" chip, and the Watch's working flag.

The Watch keeps its wire and its two lists. Its Needs you list holds exactly the Needs you threads. Its recent list holds the rest, without resolved threads and coordinator workers. A row's needs-you flag is the Needs you state, and its working flag is working or waiting.

Date grouping and row ordering use creation, latest user message and latest run request, so streaming output does not repeatedly move a row. Pinning is retained within project state groups. The existing Threads control opens the project's grouped list; choosing a project still opens its coordinator.

Each recent, project and search thread row shows a provider mark and a smaller model vendor mark, plus explicit provider/model text. A cross-vendor pairing such as GitHub Copilot with Opus shows both Copilot and Claude marks. Thread details expose the full names. Unknown brands use the neutral chip glyph and preserve the identifier. Catalog names take precedence over known-id formatting. The optional authoritative shell model identity supplies the current running/fallback model; older servers use the saved selection.

A project row leads with the title and, under it, the harness and model as the desktop prints them ("Claude Code · Opus 5.5"). The driver names the harness, so a Claude Code instance someone called "Claude Max" still reads "Claude Code", and a model name drops the maker the harness already names. A model the machine's catalog does not list is read from its id the way the desktop reads it: `claude-opus-5-5[1m]` is "Opus 5.5", `claude-sonnet-4-5-20250929` is "Sonnet 4.5". Both apps run `packages/shared/src/threadList.cases.json`. One difference remains: the iPhone says "GitHub Copilot" and "Gemini CLI" where the desktop says "Copilot" and "Gemini". The age sits at the row's edge: how long the thread has worked, else how long since it changed. A third line appears only when it says something: the machine when that tells threads apart (the project spans more than one machine, the thread runs away from home, or its machine is unreachable), then plan progress, a failure or what the thread waits for. Each line keeps to one line, so a long one cannot push the next out. A title that opens with a block a harness writes (`<environment_context>`, `<wake …>`), left by an older desktop's session import, reads "Imported session"; a tag a person typed (`<Button>`, `<T>`) is a title like any other. A thread this build cannot decode is skipped instead of failing the machine's snapshot.

Which threads are listed, their group and their label are shared cases in `packages/shared/src/threadList.cases.json`, run by `ThreadListCasesTests` here and `apps/web/src/studio/threadListCases.test.ts` on the desktop.

Vector PDFs are bundled copies of the desktop provider marks, converted with rsvg-convert. Monochrome assets follow the foreground in light/dark appearances; colored assets retain their original colors. Sources and trademark provenance are shared with the desktop provider-logo documentation. Icons load locally and require no network request. ACP Registry brands are accepted only from official, credential-free CDN icon identities, never display names.

Verification uses the deterministic `thread-lists` fixture, Swift tests and the `ThreadListParityUITests` simulator class. It checks date boundaries across DST, stable activity timestamps, state precedence, custom identities, cross-vendor models and all five date headings. The project fixture shows Needs you, Failed (a failure about 2 days old as a row, one about 12 days old behind "1 older"), Working, Waiting, Finished and a folded Resolved, with dates relative to the fixture's clock. The light and dark screenshots are `Project-groups` (Needs you and Failed with its "1 older" line at the top), `Project-failed` (after opening "1 older") and `Project-resolved` (Resolved opened). Routine checks run on a dedicated headless simulator via `make sim-build` and `make sim-test`; no physical phone is involved.
