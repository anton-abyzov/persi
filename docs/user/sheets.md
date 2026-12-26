# Edit sheets with an agent

Work on a budget, a tracker or a price list in the same sheet as your agent. You see its changes
appear while you type, formulas update at once, and the file opens in Excel when someone else needs
it.

Persi has its own editor for sheets. Documents, forms and whiteboards have editors too. They are
described at the end of this page.

## Make a sheet

The quickest way is to ask in a thread: "Make a sheet with our monthly costs, a total row and a bar
chart." The agent saves it in the project and puts a link in its reply. Click the link to open it.

![A sheet an agent made: units and revenue for eight products, with a total row](../images/sheets/open.webp)

To start one yourself:

1. Open the project and go to its **Artifacts** tab.
2. Press **+** (New) and choose **Sheet**.
3. Click a cell and type. Start with `=` for a formula, such as `=SUM(B2:B9)`.

Changes save by themselves.

## Work on it together

1. Open the sheet.
2. In a thread of the same project, ask the agent to change it by name: "In q3-budget, add a column
   with the difference from last year."
3. Keep working. The agent's changes show up in the open sheet, next to yours.

The header shows an icon for each window that has the sheet open. An agent's icon appears for a few
seconds each time it writes. Point at an icon to see who it is.

The **Version history** button lists what changed since the sheet was opened, by whom and when. If
you and the agent change the same cell at the same moment, one of the two edits stays and the list
says which edit was replaced. **Undo** is in the bar above the cells.

### Which sheets an agent can edit this way

The agent's sheet tools work on sheets in the project's `.specweave/artifacts` folder. Sheets that
agents make go there. A sheet you make with **New** or bring in with **Import** goes to
`.specweave/reports`. An agent can still change it by editing the file, and the open sheet picks up
the change. The list then says **The file on disk** instead of the agent's name. The same happens in
a thread that asks you before it changes files. For the smoothest teamwork, let the agent make the
sheet.

The sheet tools need a `.specweave` folder in the project. Without one, the agent is told to set up
SpecWeave first.

## Formulas, format and charts

- **Formulas** can use other tabs, as in `=Costs!B2`. There are about 50 functions. They cover sums,
  averages, counts, rounding, text, `IF`, `INDEX`, `MATCH`, `VLOOKUP`, and loans and investments,
  such as `PMT` and `IRR`.
- **Format** cells with the bar above the grid: bold, fill, borders, currency, percent and decimals.
- **Charts** are **Bar**, **Column**, **Line** or **Donut**. Select the labels and numbers, press
  **Insert chart**, give it a title and press **Add chart**.
- **Columns** hides or moves columns. Right-click a row or column to insert or delete.
- **Shortcuts**: press `Cmd+/` on a Mac or `Ctrl+/` on Windows and Linux for the full list.

## Excel and CSV files

| You have                  | What happens when you open it                                                 |
| ------------------------- | ----------------------------------------------------------------------------- |
| An `.xlsx` file           | You can edit it. The line at the top says **Edits save to** and the file name |
| A `.csv` or `.tsv` file   | You see a table you can only read, up to 100 rows and 30 columns              |
| An `.xls` or `.xlsm` file | It does not open here. Save it as `.xlsx` first                               |

Some Excel features do not survive a save in Persi, for example charts, pivot tables, comments,
merged cells, frozen panes, named ranges, filters, dropdowns, conditional formatting and links. If
your file has any, Persi lists them and stays read-only until you press **Edit anyway**. Work on a
copy if you need them.

To turn an Excel or CSV file into a sheet, press **Import** beside **+** on the **Artifacts** tab.
The original file stays as it was.

To send a sheet to someone, use **Export .xlsx**, **Export .csv** (the tab you are on), **Export
HTML** or **Copy Markdown**. The `.xlsx` keeps values, formulas and formats, but not charts. Export
HTML keeps the charts.

## Documents

Write a Word document without leaving the project. On the **Artifacts** tab, press **+** and choose
**Document**, or open a `.docx` file. **Export** gives you **Word document (.docx)**, **PDF** or
**Markdown (.md)**. Agents can read and write these files too.

If saving would drop something from a file made in Word, Persi names it and waits for you to press
**Save anyway**.

## Forms

Collect answers in a sheet. Press **+** and choose **Form**, then add questions under **Edit**.
People answer under **Fill in**, and every answer becomes a row under **Responses**. Forms are filled
in inside Persi. There is no public link for answers.

## Whiteboards

Draw a flow or a system with your agent on an Excalidraw board.

1. Press `Cmd+Option+W` on a Mac or `Ctrl+Alt+W` on Windows and Linux.
2. Choose **New whiteboard**, or pick one of the project's boards.
3. Draw, or ask an agent in the project to draw for you.

![A whiteboard an agent drew: how a shop works out an order total, with an example below](../images/sheets/whiteboard.webp)

The buttons at the top save the board as **PNG**, **SVG** or **.excalidraw**. Boards also open
[from Finder, Explorer or a file manager](./opening-files-and-links.md#whiteboards-from-finder-explorer-or-a-file-manager).

## Limits

- Live editing is for sheets only. If a document or a whiteboard changes on disk while you have
  unsaved edits, Persi asks whether to **Reload latest** or **Keep my edits**. Excel files ask the
  same.
- A sheet holds up to 200,000 filled cells, 50 tabs and 2 MB. The grid shows the first 500 rows and
  60 columns of a tab. The rest stays in the file.
- Excel files can be up to 25 MB. A workbook that is too large for the grid opens read-only.
- There are no date functions. `Cmd+;` or `Ctrl+;` types today's date.
- Sheets have no comments, and **Version history** cannot bring back an old version.
- A thread in plan mode can read a sheet but not write one.
- The iPhone and Android apps show CSV files and whiteboards, but do not edit them. A sheet made in
  Persi appears there as raw data. Excel and Word files do not open.
- The editors are part of Persi. An agent's work counts toward your plan or key with its provider.

To send files to someone who does not use Persi, see [Share files](./sharing.md).
