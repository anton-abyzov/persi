# The built-in browser

Look at a web page beside your chat, and let the agent use the same page while you watch. Point at
what is wrong on the page, and the agent gets the place, a picture and your note.

## Open a page

1. Open a thread.
2. Press `Cmd+Shift+J` on a Mac or `Ctrl+Shift+J` on Windows and Linux. You can also press **+** in
   the right panel and choose **Browser**.
3. Type an address, or choose one under **Local servers**.

**Local servers** lists the web pages served on the machine that runs the thread, whichever app
started them. If you see **No preview yet**, start your dev server and it appears there.

![A thread on the left and the shop page it works on in the built-in browser on the right](../images/browser/open-page.webp)

The **More** menu (three dots) has **Hard reload**, **Appearance** for light or dark, and **Zoom**.
**Show device toolbar** gives the page a phone, tablet or custom size. In the desktop app the menu
also has **Open DevTools** and **Open separate preview window**, which stays on top of other apps.

To keep the page in sight while you read the chat, press **Float preview over chat** in the address
row.

## Show the agent what to change

**Annotate preview** is the button with a pointer, to the right of the address. It is in the desktop
app only.

1. Open the page and press the button.
2. Pick a tool:

   | Tool       | Key | What it does                                               |
   | ---------- | --- | ---------------------------------------------------------- |
   | **Select** | `V` | Click a part of the page. Hold Shift to pick more than one |
   | **Region** | `R` | Drag a box, for an empty area or for several parts at once |
   | **Draw**   | `D` | Draw by hand on top of the page                            |
   | **Erase**  | `E` | Click a mark to remove it                                  |

3. Write what you want in the **Describe the change…** box.
4. Press **Attach**, or Enter. Your note and a screenshot go into your message, so you can add more
   before you send it. `Cmd+Enter` or `Ctrl+Enter` sends it at once.

You can also try the change yourself. Select a part and press **Expand annotation editor**. Change
its font, colors, border, size or spacing and see the result on the page. The agent gets the values
you chose. The page itself then goes back to how it was.

Press Esc to leave without attaching anything.

## Let an agent test the page

Ask in the thread, for example: "Open the checkout page, buy the test product and tell me what
breaks." The agent can open pages, click, type, scroll, upload files, change the page size, take
screenshots and record a video.

![An agent was asked to test a shop page. It reports one problem and shows a screenshot of the page](../images/browser/agent-test.webp)

The page floats over the chat while the agent works, so you see each step. To stop that, turn off
**Auto-show floating preview** in **Settings > Integrations > Preview and recording**. The page is
then a tab in the right panel, which you open yourself.

If the page needs you, for example to pass a human check, use it yourself. In a web browser, or for
a thread on another machine, press **Take over** first, then **Hand back** when you are done. The
agent waits in between. [Take over a tab](./remote-access.md#take-over-a-tab) has the details.

To stop agents from using the browser, turn off **Agent browser access** in **Settings >
Integrations > Agent access**. A project can have its own choice. The change applies when the
agent's session next starts. Your own tabs keep working.

## Take a screenshot or record

In the desktop app, press the camera button to save a screenshot. Hold Shift and press it to record,
then press it again to stop. The message that follows shows you where the file is.

Recordings use 30 frames per second. In **Settings > Integrations > Preview and recording** you can
choose 60, or show key and mouse presses in the video. Keys you press in password fields are left
out.

## Keep accounts apart

A profile keeps its own cookies and sign-ins. **Default** and **Incognito** are always there, and
Incognito data is cleared when the app closes.

1. In the desktop app, open **Settings > Integrations > Preview and recording** and press **Manage
   profiles**.
2. Press **Add profile**. Choose **Blank profile**, or a browser under **Import from** to copy its
   sign-ins. [Import browser sessions](./browser-import.md) says which browsers work.
3. To open a tab in a profile, press **+** in the right panel, point at **Browser** and choose it.

Agents start new tabs signed out, unless you choose a profile for them. To choose one, open its menu
in **Manage profiles** and press **Use for agents**. They can then act as you on every site in that
profile, so give them a separate one with only the accounts they need.

A project can have its own choice, which wins over the one for the machine. Look under **Browser
profile for agents** in **Settings > Projects > Project**. To keep a project's agents signed out,
choose **Isolated, no logins** there and close the signed-in tabs they still have open.

## Use your own browser instead

- **Open in**, in the **More** menu, sends the page to your default browser or to one profile in
  Chrome, Edge, Brave, Vivaldi or Helium.
- **Open links in**, in **Settings > Integrations > Preview and recording**, decides where links in
  chats and terminals open. The default is **Your default browser**. Choose **Persi** to open them
  here. If the browser profile you chose is gone, the link opens in your default browser.
- To let agents work in your own signed-in Chrome, pair it once. See
  [Chrome for agents](./chrome.md). Chrome does not let other programs control your everyday profile
  through its debugging port, so pairing is the way in.

## Limits

- **Desktop app only:** annotations, your own screenshots and recordings, DevTools, profile settings
  and **Open in**.
- **Pages from another machine** are streamed to you. For those, annotations, your own screenshots
  and recordings, and DevTools are missing in the desktop app too, and you hear no sound. The same
  is true when your app connects to a [background service](./background-service.md).
- **The iPhone and Android apps** do not show browser tabs. Open Persi in the phone's web browser to
  watch and use them.
- **The first tab can take a minute** on a machine that streams its pages. It downloads a browser of
  about 120 MB once. Some Linux servers also need
  [a one-time setup](./remote-access.md#browser-host-setup).
- **What an agent reads on a page counts toward your model usage**, like the rest of the thread.
