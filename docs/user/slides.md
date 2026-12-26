# Make and present slides

Go from a rough idea to a deck you can present, without leaving your project. Ask an agent for a
first version, fix it by hand, and present from Persi or export it to PowerPoint.

## Make a deck

1. Open the project, go to its **Artifacts** tab, press **+** (New) and choose **Slides**.
2. Type a title.
3. Under **Save in**, keep the project or choose **Playground**. A project's slides are saved in its
   folder. Playground slides stay on this machine.
4. Under **Design system**, choose one if you want your own colors and fonts. If the project has
   none, Persi looks for one in its code. [Designs](./designs.md#use-your-own-design-system) explains
   how to make one.
5. Press **Create slides**.

Now fill it, on your own or with an agent.

**With an agent.** Press **Start a thread** on the left and say what the talk is about: "Six slides
for the team on why we changed the checkout. Add speaker notes." The slides appear on the canvas
while the agent works, and you can edit at the same time.

**By hand.** An empty slide offers six layouts, such as **Title**, **Two columns** and **Quote**.
Pick one and click a text to change it. **New slide** adds the next slide.

You can also start in any thread of the project: ask for a slide deck, and the agent makes one.

![The slide editor with five slides on the left, one slide in the middle and its speaker notes below](../images/slides/edit.webp)

## Change a slide

- **Move a slide** by dragging it in the list on the left.
- Right-click a slide to **Duplicate**, **Skip slide** or **Delete** it. A skipped slide stays in the
  deck, but it is not shown or exported to PDF or PowerPoint.
- **Ask for one change.** Select something on the slide and press **Ask agent**. The agent gets the
  layers you selected and a picture of them.
- **Write speaker notes** in the field under the slide.
- **Go back** with **Version history**. It works as it does for
  [designs](./designs.md#go-back-to-an-earlier-version).

Changes save by themselves. If you and the agent change the same thing at once, Persi asks you to
choose **Take theirs** or **Keep mine**.

## Present

Press **Present** at the top of the editor. For your notes, press **Presenter view** instead. It
shows the current slide, the next one, your notes and a timer.

![A slide shown full screen while presenting](../images/slides/present.webp)

| Key               | What it does             |
| ----------------- | ------------------------ |
| Arrow keys, Space | Next or previous slide   |
| A number          | Jump to that slide       |
| `P`               | Presenter view on or off |
| `F`               | Full screen on or off    |
| `Esc`             | Leave                    |

Presenter view opens in the same window as the slides. The app does not send the slides to a second
screen while your notes stay on the first. If you need that, export to PowerPoint.

## Export

Press **Export** at the top and choose a format.

| Choose                          | You get                                           |
| ------------------------------- | ------------------------------------------------- |
| **PowerPoint of all slides**    | A `.pptx` file with your speaker notes            |
| **PDF of all slides**           | One page for each slide                           |
| **PNG**, **PNG at 2x**, **SVG** | A picture of one slide                            |
| **Standalone HTML**             | One slide as a web page that opens in any browser |

In the PowerPoint file, text and simple shapes stay editable. Gradients, components and HTML parts
become pictures. PowerPoint breaks lines in its own way, so look through the file before you send it.

## Bring in a PowerPoint file

1. Open the designs page with `Cmd+Option+D` on a Mac or `Ctrl+Alt+D` on Windows and Linux.
2. Press **Import PowerPoint…** next to **Slides** and choose the `.pptx` file.
3. Check the title and where to save it, then press **Import**.

Text, simple shapes, pictures and speaker notes become slides you can edit. Persi then lists, slide
by slide, what it could not keep. Charts, tables, SmartArt, video, audio and freeform shapes are left
out. Your PowerPoint file does not change.

If you only want to look at a deck, click its link in a thread. It opens in the viewer, and nothing
is imported.

## Limits

- Slides are always 1920 by 1080, which is 16:9.
- There are no animations between or inside slides. For those, ask an agent for a
  [motion presentation](./pages.md#play-a-motion-presentation).
- Imports can be up to 50 MB and 200 slides. Files with macros (`.pptm`) are refused.
- The deck editor has no public web link. Send an export instead.
- The first export to PNG or PDF can take a minute. Persi downloads a small browser once, about
  120 MB, to draw the pages.
- The iPhone and Android apps have no deck editor. Make and present slides on a computer.
- The editor is part of Persi. An agent's work counts toward your plan or key with its provider.
