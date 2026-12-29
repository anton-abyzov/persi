// Persi Jarvis on Windows, the scratch window of the parity run on a PC (increment 1954, run plan
// A4). The test-package job of .github/workflows/jarvis-windows.yml compiles it with Windows
// PowerShell 5.1 Add-Type into persi-parity-scratch.exe in the package's tests\bin folder, as the
// self-test compiles its own window. Persi Jarvis acts only in these windows during the run.
//
// It has a File and an Edit menu and one text box, holds nothing but what is typed into it, adds
// "(administrator)" to its title when elevated, and closes itself after an hour.
//
//   persi-parity-scratch.exe [title] [left] [top]
using System;
using System.Drawing;
using System.Security.Principal;
using System.Windows.Forms;

public static class PersiParityScratch {
  [STAThread]
  public static void Main(string[] args) {
    Application.EnableVisualStyles();
    bool admin = new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator);
    Form form = new Form();
    form.Text = (args.Length > 0 ? args[0] : "persi-parity-scratch") + (admin ? " (administrator)" : "");
    form.StartPosition = FormStartPosition.Manual;
    form.Location = args.Length > 2 ? new Point(int.Parse(args[1]), int.Parse(args[2])) : new Point(200, 200);
    form.Size = new Size(560, 380);
    RichTextBox box = new RichTextBox();
    box.Dock = DockStyle.Fill;
    box.Font = new Font("Consolas", 12);
    MenuStrip menu = new MenuStrip();
    ToolStripMenuItem file = new ToolStripMenuItem("File");
    file.DropDownItems.Add("Close", null, delegate { form.Close(); });
    ToolStripMenuItem edit = new ToolStripMenuItem("Edit");
    edit.DropDownItems.Add("Select all", null, delegate { box.SelectAll(); });
    edit.DropDownItems.Add("Delete", null, delegate { box.SelectedText = ""; });
    menu.Items.Add(file);
    menu.Items.Add(edit);
    form.MainMenuStrip = menu;
    form.Controls.Add(box);
    form.Controls.Add(menu);
    Timer cap = new Timer();
    cap.Interval = 60 * 60 * 1000;
    cap.Tick += delegate { form.Close(); };
    cap.Start();
    Application.Run(form);
  }
}
