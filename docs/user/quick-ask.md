# Ask Persi from any app

Press a shortcut, type a question and read the answer in a small window, without leaving the app you
are in. It is called **Quick ask**. It is part of the desktop app and is on from the start.

## Ask a question

1. Press the shortcut. The window opens on the display where your pointer is.

   | System           | Shortcut                                            |
   | ---------------- | --------------------------------------------------- |
   | Mac              | `Option+Shift+Space`                                |
   | Windows          | `Alt+Shift+Space`                                   |
   | Linux on X11     | `Alt+Shift+Space`                                   |
   | Linux on Wayland | None. Choose **File > Quick Ask** in the app's menu |

2. Type your question. On Mac and Linux you can also
   [dictate it](./composer.md#dictate-a-message). To add a file, paste it or use the attach button.
3. Press Enter. The window grows and the answer appears in it.
4. Press Esc, or click anywhere else, to hide the window.

**File > Quick Ask** in the app's menu opens the same window on every system. On Windows and Linux,
Persi can keep running with a tray icon after you close its window. That icon has **Quick Ask** too.

Open it again and you are back in the same conversation. Press **New** to start another one. If the
answer turns into real work, press **Open in Persi** to go on in the main window. It is a normal
thread, with everything you already said.

## Choose who answers

The first button in the window says where your message goes.

- **Persi** is your personal assistant. It remembers you and your work. This is the default.
- **Plain chat** has no memory and belongs to no project. Use it for a question that should leave
  nothing behind in your assistant's memory.

If your assistant is not set up on this machine, the question goes to a plain chat, and the window
says **Persi is not on this machine**.

With more than one machine added, a second button lets you choose where the conversation runs. A
machine that is offline cannot be chosen.

## Change how it opens

Open **Settings > App > Quick ask**.

| Setting                | What you can choose                                                |
| ---------------------- | ------------------------------------------------------------------ |
| **Quick ask**          | On or off. **Open now** shows the window                           |
| **Quick ask shortcut** | Your own keys, with at least Control, Alt or Command               |
| **Send to**            | **Persi** or **Plain chat** for a new conversation                 |
| **Quick ask machine**  | Where a new conversation starts. Shown when you have more than one |
| **Quick ask position** | **Upper third** (the default), **Center** or **Where I left it**   |
| **Quick ask size**     | **Compact**, **Regular** (the default) or **Large**                |
| **Quick ask glass**    | Shows the desktop blurred through the window. On by default        |

## If the shortcut does nothing

Open **Settings > App > Quick ask** and read the line under **Quick ask shortcut**.

- **No shortcut is active** means the system or another app already uses those keys. Record others.
- Persi refuses keys that the system, its own menu, SnapShots or an installed page already use, and
  says which one it is.
- If you use several Persi accounts on one computer, the shortcut works in the first account you
  added.
- On Linux with Wayland, an app cannot have a shortcut that works everywhere. Use the menu.

## Limits

- There is no Quick ask in a web browser or on the phone.
- Persi must be running. The shortcut does not start it.
- There is one window with one conversation at a time.
- Dropping a file from another app often fails, because the window hides when you click elsewhere.
  Paste the file or use the attach button.
- It does not open over a locked screen.
- Glass needs a Mac, or Windows 11 22H2 or later. Other systems show a solid window.
- Dictation is not available on Windows.
- Each question counts toward your model usage, as in any other thread.
