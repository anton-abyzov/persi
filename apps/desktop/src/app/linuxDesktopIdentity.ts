/** What GNOME matches a window to its menu entry by. No imports: the windows program (2018) uses it too. */
export const resolveLinuxDesktopEntryName = (isDevelopment: boolean): string =>
  isDevelopment
    ? "com.specweave.SpecWeaveStudio.Development.desktop"
    : "com.specweave.SpecWeaveStudio.desktop";

export const resolveLinuxWmClass = (isDevelopment: boolean): string =>
  isDevelopment ? "specweave-studio-dev" : "specweave-studio";
