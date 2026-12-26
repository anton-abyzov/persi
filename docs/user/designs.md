# Design a screen and turn it into code

See a screen before anyone builds it. Draw it yourself or ask an agent, use your own colors and
components, and send the finished frame to a coding thread that builds it in your project.

Persi has its own design editor for this, so there is nothing else to install.

## Draw or ask for a screen

1. Open the designs page: press `Cmd+Option+D` on a Mac or `Ctrl+Alt+D` on Windows and Linux. You can
   also open the **...** menu of a project in the sidebar and choose **Designs**.
2. Choose how to start:
   - **Design from code** if the screen belongs to an app you already have. Choose the project, say
     what the design should show and press **Start design**. An agent reads the project's components
     and styles first, then draws.
   - **Design** for an empty canvas. Give it a title, choose where to save it and press **Create
     design**.
3. Work on the canvas. On the left is the design's thread. If there is none, press **Start a thread**
   and describe what you want. The agent draws on the same canvas while you edit.

To change one part, select it and press **Ask agent**. Your request goes to the thread with the
selected layers and a picture.

To draw by hand, use the tools at the top of the canvas or their keys: `F` for a frame, `R` for a
rectangle, `T` for text, `C` for a comment. A frame is one screen or one part of a screen. Put each
screen in its own frame, because frames are what you export and send to code.

Changes save by themselves. If you and the agent change the same thing at once, choose **Take
theirs** or **Keep mine**.

## Use your own design system

A design system holds your colors, type, spacing and components. A design that uses one looks like
your product, and the coding thread later gets the real names from your code.

To make one from a project you have:

1. Open **Settings > Projects > Design systems**.
2. Press **New design system** and choose **From this project's code**.
3. Choose the project and press **Scan project**.
4. Press **Propose** with the name of the system you want. A review opens.
5. Clear the check of anything you do not want, then press **Create design system**. Nothing is saved
   before this.

The same menu has four more ways to start:

| Choose                 | When                                                                        |
| ---------------------- | --------------------------------------------------------------------------- |
| **Start from scratch** | You want to enter colors and type yourself                                  |
| **From a tokens file** | You have design tokens as JSON, or a Figma variables export                 |
| **From Figma desktop** | The Figma desktop app is open and **Enable desktop MCP server** is on in it |
| **Describe it**        | You want an agent to propose one from a description                         |

To use a system, choose it in the list beside the design's title. You can also pick it when you
create a design or [slides](./slides.md). A system from another project is copied into this one.

When your code changes, press **Rescan** next to a system that came from code. Persi shows what is
new, changed or removed, and you confirm it again.

## Turn a frame into code

1. Select the frame, or anything inside it.
2. Press **Implement this frame** at the top of the editor.
3. Choose **New coding thread**, or one of the project's threads.
4. Press **Send frame**.

The thread gets a picture of the frame, its exact layout, the tokens it uses and the matching
components from your design system. The agent then builds it in your project. Review the result like
any other change, for example in [source control](./source-control.md).

The thread gets the frame as it is when you send it. If you change the design later, send it again.

A design in the **Playground** has no project, so the button is not there. Open the
**Playground** menu in the editor's header and choose **Connect to a project…** first. The design
keeps its history and comments.

## Go back to an earlier version

1. Press **Version history** at the top of the editor.
2. Find the version you want. The list shows when each one was saved, and whether by you or an agent.
3. Press **Restore**, then **Restore** again to confirm. What you had before stays in the list.

Before a big change, press **Save version** and give it a name. Named versions are saved with the
project's files and kept for good. Autosaves stay on this machine, and the list shows the last 30.

## Comment, share and export

- **Comments**: press `C` and click a layer or the canvas.
- **Share** sets what your own devices and your agent threads may do: **Can edit**, **Can comment**
  or **Can view**. Both can edit at first. **Copy link** is for your own devices, not for other
  people.
- **Export** gives you one frame as **PNG**, **PNG at 2x**, **SVG** or **Standalone HTML**, or all
  frames as a PDF. To show a design to someone else, send an export.

## Limits

- There is no public web link to a design.
- The designs page shows designs on the machine you have open. A project that lives only on another
  machine has no **Designs** item here.
- An image can be up to 10 MB. A design can have up to 200 pages, with 5,000 layers on each.
- The first PNG or PDF export can take a minute. Persi downloads a small browser once, about 120 MB,
  to draw the pages.
- The iPhone and Android apps have no design editor.
- The editor is part of Persi. An agent's work counts toward your plan or key with its provider.
