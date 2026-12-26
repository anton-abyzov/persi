# Import browser sessions

The desktop app can import cookies from another browser so you can reuse its signed-in sessions
in the preview browser.

Open
**Settings → Integrations → Preview and recording → Browser profiles → Manage profiles → Add profile**,
then choose a browser under **Import from**. Under **Into**, choose **New profile** or one of
your existing profiles. Close the source browser before importing, and allow an operating-system
keyring unlock prompt if one appears.

A profile keeps its own cookies. Agents use none of your profiles until you choose one for them, for
the machine with **Use for agents** in a profile's menu or for one project in its settings. See
[The built-in browser](./browser.md#keep-accounts-apart).

This is a one-time copy. Later login changes stay separate between the two browsers, and some
sites may still require you to sign in again.

On macOS, Safari imports need Full Disk Access. Choose **Allow**, drag Persi into the
System Settings permission list, and turn access on. **Continue** becomes available when access
is detected. macOS may require you to quit and reopen Persi before the grant applies; reopen
the import wizard afterward. You can revoke Full Disk Access once the import is done.

On a Mac you can import from Chrome, Edge, Brave, Vivaldi, Opera, Arc, Helium, Firefox and
Safari. On Linux the same list applies without Arc and Safari.

On Windows, import supports Firefox and Helium profiles that use standard profile encryption.
Other Chromium-based browsers use app-bound encryption and cannot be imported. Partitioned cookies
are skipped on all platforms.
