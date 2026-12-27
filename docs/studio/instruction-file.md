# Repository instruction file

Project settings > Instructions shows the repository's own instruction file above "Project instructions". The two are different. The file lives in the project folder, and every agent tool that opens the folder reads it. "Project instructions" is text the app stores and adds only to its own threads.

## Which file is edited

| In the project root                           | Edited file |
| --------------------------------------------- | ----------- |
| `AGENTS.md` exists, with or without CLAUDE.md | `AGENTS.md` |
| Neither file exists                           | `AGENTS.md` |
| Only `CLAUDE.md`, and it only imports AGENTS  | `AGENTS.md` |
| Only `CLAUDE.md`, with rules of its own       | `CLAUDE.md` |

The section names the file and the reason before anything is typed. A personal project or a project without a folder has no such section.

## Saving

The machine that holds the project folder does the write (`apps/server/src/project/InstructionFile.ts`).

- The path must stay inside the project root after links are resolved. A link that leaves the folder, a file over 512 KiB and a file that is not UTF-8 text are shown as not editable.
- A new file is created only when none exists. An existing file is rewritten only while it still hashes to what the editor read. Otherwise nothing is written and the person chooses "Load the file from disk" or "Save my text over it".
- A byte order mark and CRLF line endings are kept.
- Nothing is committed. The change shows with the folder's other changes.

`projects.instructionFileSave` needs the file write scope and `projects.instructionFileDraft` needs the operate and file read scopes. The client hides the buttons without them, and the server refuses the call.

## Draft for me

Offered only when the file is missing or empty. The host reads a capped sample of the folder (`InstructionSample.ts`): the README, contribution guides, manifests, lint and tool settings, CI workflows and other agent files, 40,960 bytes in total. Ignored files, links and files named like secrets are skipped, and lines that assign a secret are left out.

One model call without tools writes at most 6 one-line rules, each with a verbatim quote and the file it came from. The call runs on the project's Daily model, or the project default, and falls back to the text generation model. Providers that cannot run a one-off text call here are skipped.

A rule is kept only when its file was sampled and the quote is found in it (`InstructionDraft.ts`). Sampled text is fenced as data. A line that grants a permission, names a credential, names a host or a network command, skips a check or a review, or imports another file is left out and listed with its reason. The person can edit, remove and add lines. Nothing is written until Save, and Stop cancels the call.

The source of each saved drafted rule is kept in the app's state folder, not in the file. The section lists them and says "Source line no longer found" when the quoted line has gone.

## Checks

| Check             | Command                                                                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Server rules      | `node node_modules/vite-plus/bin/vp test run apps/server/src/project/InstructionFile.test.ts apps/server/src/project/InstructionDraft.test.ts` |
| Service and scope | `node node_modules/vite-plus/bin/vp test run apps/server/src/project/ProjectInstructionFileService.test.ts`                                    |
| Section           | `node node_modules/vite-plus/bin/vp test run apps/web/src/components/studio/ProjectInstructionFile.test.tsx`                                   |
| Headless          | `node tests/project-workspace/instruction-file-check.mjs` from `apps/web`, with the fixture of `tests/project-workspace/README.md` running     |

## Proof limits

- Copilot and Gemini registry instances have no one-off text call, so they cannot write a draft.
- The Codex one-off call runs in a read-only sandbox with an empty folder. It is not a session without a shell.
- The headless check uses a synthetic draft. A draft from a real provider is not covered by a committed test.
