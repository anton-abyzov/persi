# Messages and context

The composer is the message box where you give an agent its task. Add files, quote a
previous response, or include a skill when the task needs more context. You can queue
messages while the agent works, and edit an earlier prompt to go back.

Messages can contain up to 120,000 characters. Longer drafts stay in the composer
so you can shorten them or split them into several messages.

Enter sends a message. You can change which keys send in **Settings → App → General →
Send shortcut**. See [keybindings](./keybindings.md#composer-controls).

Pasting 32 KiB or more of text adds that fragment as a text-file attachment so
the agent can inspect it without filling the model context. A smaller paste also
becomes an attachment when inserting it would exceed the message limit. On a
hardware keyboard, use `Cmd+Shift+V` on Apple devices or `Ctrl+Shift+V` elsewhere
to keep a large paste editable in the composer instead.

## Attach files

Attach up to 100 files per message. At most 20 of them can be images. Each image
can be up to 10 MiB, with at most 22 MiB of images in one message. Other files,
including videos, can be up to 50 MiB each, subject to the environment's upload
support and limit. The agent receives them on the environment's machine. Provider
and model limits still apply, including images already in the conversation. A video
attachment gives the agent a file path; it does not enable native video input.

Uploads begin when you add an attachment. All uploads must finish before the
message can send. Retry or remove a failed upload. On web and desktop, reloading
before an upload finishes requires you to attach that file again.

You can drag or paste images into the web or desktop composer. HEIC and HEIF
photos are converted to JPEG there. Photos over the image limit are also resized
to fit. In the phone apps, use the attach button in the composer to add photos
from your library or the camera. You can also record a voice or video memo there.
Persi turns a memo into text, which you can check before you send it.

See [images and videos](#images-and-videos-in-messages) for previewing and saving media.

## Files in question answers

When an agent asks you a question, you can answer with a file, for example a screenshot. On web and
desktop, use **Attach files** or paste an image into the answer field. Send the file by itself, with a
selected option or with a typed answer. In the phone apps, type your answer in the composer. You can
add photos there, but not other files.

Questions that accept only the listed choices do not take files. If the option is missing where you
expect it, update Persi on the computer that runs the thread.

Each question keeps its own files as you move between questions, and your normal draft stays
separate. Wait for uploads to finish before you submit, and retry or remove a failed one. If sending
the answer fails, the draft stays so you can try again.

The files go to the computer that runs the thread, and the agent opens them there. One set of
answers takes up to 100 files, of which at most 20 can be images. Size limits are the same as for a
[message](#attach-files). Sent files stay in the thread history. Reverting a thread removes the files
of the answers it discards, and deleting the thread removes its files like other attachments.

## Send while the agent is working

On web and desktop, choose **Settings → Projects → Threads → Follow-up behavior** to queue
new messages for a later turn or steer the running turn immediately. The setting
applies to this client; already queued messages keep their place. Queue waits until
the current turn finishes, then starts the next eligible saved message. It does not
promise delivery at the next tool boundary. Steer sends into the current turn now
when the active provider supports it. Steer and Stop are separate actions.

Queued messages are saved on the server and can be edited, reordered, or removed
above the composer. Switching threads or closing the browser preserves the queue;
the environment's server must stay running for work to continue.
`Cmd+Enter` on macOS or `Ctrl+Enter` on Windows and Linux uses the opposite action:
it steers when your default is Queue and queues when your default is Steer.

Use `Cmd+Shift+Enter` on macOS or `Ctrl+Shift+Enter` on Windows and Linux to send
the oldest queued message as a steer. This leaves the current draft intact and
requires an active turn that supports steering. Change
`thread.steerQueuedMessage` in **Settings → App → Keybindings** to use another shortcut.

Press `Option+Up` on macOS or `Alt+Up` on Windows and Linux with the cursor at the
start of the composer to edit the most recently queued message. Change
`thread.editQueuedMessage` to use another shortcut.

In the phone apps, a message you send while a turn runs is always queued. The
message field then reads "Queue a message…". To steer, reorder or resume the queue,
use web or desktop.

## Start in background

In a new chat, press `Cmd+Enter` on macOS or `Ctrl+Enter` on Windows and Linux to send it
and open another new chat. In an open chat, `Cmd+Option+Enter` or `Ctrl+Alt+Enter` sends
and opens a new chat. In a project thread it sends and opens the coordinator.

A success notice appears after the server accepts the launch. If
launching fails, the failed draft remains recoverable. Background work still runs on
the selected environment; closing this browser does not keep a sleeping or stopped
host running.

## Drafts on the phone while a computer is offline

If the computer is offline, the phone apps keep your draft but do not send it. The
composer says "Machine unavailable. Your draft is kept." Send the message once the
computer is back.

## Custom models

On web and desktop, use Settings → Providers → a provider's **Models** section to add an unlisted model with a custom
name and options. Only options supported by the provider integration affect turns. Antigravity
uses its account catalog and does not support custom models.

## Model defaults

Persi remembers your provider, model, and model options for new threads. A
project's configured model takes precedence; resetting that project setting
returns to the remembered selection.

Leaving reasoning level or service tier unset uses the provider's own configuration.

## Quote an assistant response

On web and desktop, select text within one assistant response and choose
**Cite**. You can add a comment about the quote and write instructions around it.

Select the quote in a draft or sent message to return to its source. If the source
is unavailable or has changed, the saved quote remains readable.

The chip shows your comment when it has one, or a short quote preview otherwise. Use the pencil
button to add or change the comment. To remove the citation, place the caret beside its chip and
delete it like other inline context. Copying, reloading, and restoring a
[stashed prompt](#prompt-stash) keep each comment
with its quote, and sending tells the agent which words were quoted and which comment you wrote.
The quoted text and comment count toward the message limit.

The phone apps cannot create citations.

## Recall a sent prompt

Press `ArrowUp` in an empty composer to bring back the last prompt you sent in this thread. Press
`ArrowUp` again to go further back, and `ArrowDown` to come forward. Moving forward past the newest
prompt clears the composer. Recall walks the prompts loaded in the thread. Attachments, terminal
context, and other extras from the original message are not restored, only the text you typed. A
composer that holds an attachment or a picked element does not count as empty.

When the composer has text, the arrow keys move the caret as usual. Recall takes over only while
the text is an unedited recalled prompt, with the caret on the first visual line for `ArrowUp` or
the last visual line for `ArrowDown`, counting wrapped lines. Editing a recalled prompt turns it
into a normal draft.

## Edit an earlier prompt

On web and desktop, choose **Edit from here** beneath a sent message to rewind
the conversation to before that message. Choose **Revert and keep changes** to
leave workspace files as they are, or **Revert files too** to restore them as well.
**Revert files too** works only for threads running in their own worktree. It is also
refused when another thread or agent session uses that directory, a folder
inside it, or a folder that contains it, since restoring would erase their
changes. When the restore is refused, choose **Revert and keep changes**.
The selected prompt and its attachments return to the composer for editing and
resending. Any unsent draft stays above the restored prompt.

This removes the selected message and later conversation from the active thread
and provider history. It does not undo external actions or separate provider
memory. The action is available only when the provider supports rewind.

## Prompt stash

On web and desktop, press `Cmd+S` on macOS or `Ctrl+S` on Windows and Linux to save
the current prompt and its attachments for later. Wait for uploads to finish first.
With an empty composer, the same shortcut restores a single stash or opens the
stash menu when there are several.

Stashes containing uploaded files must be restored in their original environment.
Those files are retained for 24 hours. After an upload expires, restore the prompt
and use **Attach again** or remove the missing file before sending.

## Dictate a message

In the desktop app, press `Cmd+Shift+D` on macOS or `Ctrl+Shift+D` on Linux to start
or stop dictation. The words go into your draft. Dictation is not available on Windows.

In the phone apps, tap the microphone in the composer and speak. Words appear in your
draft at the cursor as they are heard, ready to edit. Tap again to stop. The microphone
also turns itself off after 60 seconds without new words. Nothing is sent until you
send the message.

On iPhone, speech is recognized on the phone when Apple supports that for your
language. Otherwise Apple's speech service does it.

## Queued messages

The composer uses your **Follow-up behavior** preference while the agent is working.
Queue saves a later turn; Steer sends into the current turn when supported. The queue
banner says **Queue · after current turn**. Use the opposite-action shortcut described
above to override your preference for one message.

Queued messages appear above the composer. Rows show a thumbnail of any attached image alongside
the text. Drag a row by its handle to reorder it, use the handle's arrow keys, promote the message
to a steer, or remove it.

If the server restarts, saved queued messages keep their order and are held. Press
**Resume** in an empty composer on web or desktop to continue. You can edit, reorder, or
remove held messages without starting them.
When the restart or an update continues a turn it cut off, the messages it held run after that
turn, and the ones an update removed from the queue are queued again behind them. A queue you held
with Stop stays held until you resume it.

The pencil on a queued row opens that message in the composer for editing. The original message
stays in the queue until you save, and its row is highlighted while you edit. The message's
attachments appear above the text with a remove control, and new images can be added the usual way.
The checkmark saves the queued message in place; **Cancel** on its row leaves it unchanged. Whatever
you had typed in the composer before starting the edit is restored afterwards. If the queued
message starts or is removed while you are editing, the edit ends: changed content moves into the
composer when it is empty, and is discarded otherwise.

## Commands and skills

Type `/` for commands or `$` to add a skill from the selected environment and
provider. These menus are on web and desktop.

The slash menu also includes skills unless you turn off **Settings → App → General →
Show skills in slash menu**. Only skills enabled for the provider are listed.

A skill can name the tools, programs and operating system it needs. If one of them is missing on
the computer that runs the thread, the skill is left out of the menu, and **Settings → Skills** shows
**Cannot run here** with the reason. Skill authors can read how to
[declare what a skill needs](../studio/workflow-capabilities.md).

After you add or change skills, plugins, or MCP servers, use **Restart agent
session** in the command palette on web and desktop. The conversation continues,
and your next message starts the agent again with the new setup.

Provider commands must start the message to run. Persi commands such as
`/model` and `/plan`, and skill mentions, work on any line.

Send `/compact` in an existing conversation to reduce context usage when the
provider supports it. Web and desktop also offer compaction from the context meter.

## Goals

With Codex and Claude, send `/goal` followed by what "done" means, for example
`/goal all tests in packages/api pass`. The agent keeps working across turns
until it judges the goal met. The thread shows **Goal** while it works, and a
row above the composer shows the goal and its progress.

- `/goal` alone shows the current goal. `/goal clear` removes it.
- Codex also supports `/goal pause` and `/goal resume`. Stopping a Codex goal
  pauses it.
- Stopping Claude ends the current turn, but the goal stays set. Claude checks it
  again at the end of your next message.

## Context in your message

Context you attach lands where your cursor is, as a chip inside your text: a terminal excerpt,
a review comment from a diff or file, a preview annotation, or a file. You can type before and
after a chip, move it by cutting and pasting, and delete it like a character. Hover a chip for
its brief details. Select a terminal excerpt to open its captured output, or select a review
comment, picked element, or preview annotation to open its full details. Chips read as "Terminal
excerpt, Terminal 1 lines 3-4" and similar to screen readers.

A pull request appears as its icon and number. Its color reflects whether it was open, draft,
merged, or closed when it was attached. Select it to inspect the captured title and branches,
then choose **Open pull request** to visit the pull request. On web and desktop, type `#` to browse the newest
pull requests in the current project's repository. Continue typing digits to filter the recent list
by any part of its pull request numbers. A complete number is also resolved directly, even when that
pull request is older than the recent list. Type a single word after `#` to search pull requests in
the repository by text. Choose a result to insert it as a chip.

Another thread can be context too. Type `@` followed by part of its title to pick one from
the same server, or on web and desktop drag a thread out of the sidebar and drop it on the
composer; a multi-selection drops together. The chip shows the thread's current title and
opens it when selected. Your prompt only carries a reference: the agent reads the thread's
history on demand, so attaching a long thread costs nothing until the agent looks. Attaching a
thread does not change it, and the agent cannot send messages to it unless you ask.

Images keep their thumbnail shelf above the text and also get a chip at your cursor, so you can
say exactly which image you mean. Deleting an image chip leaves the image on the shelf; removing
the thumbnail asks first when the image is still mentioned in your text, then removes both. Files
exist only as chips: deleting a file's last chip removes the file from the message.

Copy text that holds chips and paste it into another draft, in the same thread or another one,
and the chips come along with what they point to. Images and files are fetched again from the
environment they came from; while that happens the chip shows a dashed outline, and if it cannot
complete Persi tells you and leaves the chip for you to remove or replace. A chip whose
context is no longer available shows the same dashed outline; hover it for what to do.

Copying a message with the copy button, or copying text out of it, gives other apps readable
Markdown with a link in place of each chip. Older messages that were sent before chips still
show their context. Stashing a prompt keeps its chips and what they point to; restoring brings
them back.

In the phone apps, tap a photo or file attached to a message to open it.

## Attached files

Select a file chip in your draft or a sent message to preview it. Code and JSON use syntax
highlighting; Markdown, HTML, CSV, and TSV offer rendered and raw views. Audio files have
playback controls. Large text files show a limited preview; save the file to read it in full.

On web and desktop, files open beside the conversation with the same controls as a workspace
file: a header row with the view toggle, **Copy contents** and **Save file**.

In the phone apps, tap a file the agent links to open it in the viewer. iPhone offers
**Copy path**. Android offers **Share path** and, under **More**, **Copy path**.

## Images and videos in messages

Select an image or video attachment or link to preview it. Playback support depends
on your browser or device; save an unsupported video to open it in another app.

### Edit a video

On web and desktop, **Edit video** is on a video in a reply or a report, and in the header or
below the picture of one that is open: an attachment, sent or not, an artifact or a linked file.
It opens the same editor everywhere. There you compare up to 8 versions, add timed notes, place
another video over part of it and export a new WebM file. The original file never changes.
An edit you start before sending is there again on the sent message. **Back** returns to the
report or artifact you came from. Export needs the desktop app or a Chromium browser.

Persi has to be able to read the file. A video that plays straight from another website has no
**Edit video**; save it and attach it to a message. A video inside an HTML page has none either;
open the video file itself.

### Save media

On web and desktop, right-click media to save it or copy its path or URL. The phone
apps have no save action.

File links refer to the environment's machine, including when you connect remotely.
Previews use the original file, even outside the workspace. Moving or deleting it
can break the preview, so save a copy if you need to keep it.

## Files outside the workspace

Follow an agent's file link to read a report or other file outside the workspace.
These files open read-only. An HTML file outside the workspace cannot load scripts or
styles from neighboring files. Images, video and audio in its own folder do load.

## HTML and PDF files in the file viewer

On web and desktop, HTML and PDF files open as rendered pages. Switch an HTML
file to source view to read its markup; a link to a specific line opens source
automatically. HTML previews cannot access your Persi session.

The file viewer recognizes images, HTML, and PDF files by their filename extension,
including filenames or folders containing `#` or `?`.

In the phone apps, tap a link to a PDF to read it in the viewer.
