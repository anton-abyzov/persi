# Screen sharing

See the screen of one of your own machines from another of your own devices, through Persi. The machine being viewed must be a Mac or a Linux computer. A device that views it can also ask to control it
(pointer, scroll and keys), which a person at that machine allows separately. Windows machines
and the phone viewer come in later versions.

This page describes a Mac first. For Linux, start at
[Share a Linux computer](#share-a-linux-computer).

Screen sharing is off on every machine until a person turns it on at that machine.

## Turn it on

1. At the Mac you want to view, open Settings > Machines. Under "This machine" there is a section named Screen sharing; the switch is there, not on a card. If that window is showing another machine, the section only says "Turn this on at that machine": switch the window back to this Mac first.
2. Turn on "Let your approved devices view this machine's screen". macOS asks for Touch ID or your account password. That is the app
   checking that a person is at the machine; a click alone never turns it on.
3. The first time, macOS also asks for Screen Recording for Persi
   (System Settings > Privacy & Security > Screen & System Audio Recording). Without it there is
   nothing to show, and the card says so.

There is no way to turn it on from another machine, from a thread, or from a settings file.
Turning it off needs no authentication and ends a session that is running.

## Before you travel

Do this for each computer you leave behind. Then read
[On the device you take with you](#on-the-device-you-take-with-you) and
[If you lose a device](#if-you-lose-a-device).

### A Mac you leave behind

Set up each device while someone is at the Mac. In the installed Persi app, verify the machine link, then request a view. At the unlocked Mac, choose **Always allow** and complete the code check. Request control from that same device. At the Mac, choose **Always allow** with **Can unlock** checked and authenticate. If control is already allowed, you can enable **Can unlock** for that device in Settings > Machines > Screen sharing. If control expired, request it again while the Mac is unlocked.

Open **Ready while away** under that device on the Mac. The checks are read-only and stay on the Mac. An unknown result means Persi could not verify the setting. Check it locally before leaving.

- **Sharing and storage.** Keep Persi running and connected with sharing on. It must be able to read and save grants. If a file cannot be opened, Persi preserves a sealed copy when possible. Try reopening Persi before turning sharing on again. If the file still cannot be read, authenticated setup can start a fresh list.
- **Permissions and helper.** Allow Screen Recording and Accessibility in System Settings. Reopen Persi if macOS asks. The installed helper must support lock-screen control.
- **Link and dates.** Check the device link and the end dates for viewing, control and unlocking. The earliest date limits unattended access. Each view admitted by a saved grant from the linked desktop app renews existing control and unlock permissions for 30 days, even if control never starts. Browser views do not renew them. Expired permissions require fresh approval. A warning appears with less than 7 days left. The viewing app keeps the last confirmed end date and check time locally for the machine list. Reconnect to check for changes. Remove revokes the device’s grants.
- **Last unlock.** Lock the Mac and use the other device’s Unlock panel. Enter the Mac login password there. Persi does not save it. Confirm you can control the desktop, end the session and check that the Mac locks again. Repeat after changing grants.
- **Updates.** Check the app and service separately. Resolve failures or holds and let pending work finish if an update is waiting for quiet. Test again after installation.
- **Power and sleep.** Connect AC power, keep the lid open on a laptop and prevent automatic system sleep on AC. Check that Persi opens at sign-in and that automatic logout will not end the session. The display can sleep. Require the password immediately after locking.
- **Restarts.** Check when automatic macOS installs could restart the Mac. Arrange local help after a restart. Persi cannot unlock FileVault before startup, sign in at the login window or switch users. Leave FileVault enabled. The card also has a row for a restart that macOS is waiting for. Persi cannot read that on a Mac, so the row always says **Unknown**: look in System Settings > General > Software Update yourself.

### A Linux computer you leave behind

Set up each device as in [Turn it on (Linux)](#turn-it-on-linux), with **Always allow** for viewing.
Then allow control from the same device. **Can unlock this computer** lets it past the lock screen.
**Can sign in at the login screen** lets it in after a restart, when nobody is signed in.

Open Settings > Machines > Screen sharing in Persi on that computer. **Ready while away** is there for
each device that may control it. The checks run as you, without `sudo` or a dialog. They change
nothing and stay on the computer. Each row says **Pass**, **Review**, **Failed** or **Unknown**, with
a step that starts with the computer's name. **Unknown** means Persi could not read the value. Check
it yourself.

- **Sharing, display and link.** Sharing is on, its settings can be read and saved, a display is
  connected and the device is linked. Keep the display connected.
- **Permissions and dates.** The end dates for viewing, control, unlocking and the login screen. A
  warning appears with less than 7 days left. Without the login screen permission the row says
  **Review**, because you need it only after a restart.
- **Last unlock.** Lock the computer and unlock it from the other device. Do it again after any
  change to that device's permissions: an unlock from before the change does not count.
- **Updates.** The installed version and state of the app and of the background service. A service of
  another version than the app says **Held**.
- **Before anyone signs in.** Persi's screen service and its
  [background service](../user/background-service.md) must start with the computer, and the network
  must connect without a person. A Wi-Fi password kept in your own keyring waits for you to sign in.
- **Power and sleep.** AC power, automatic suspend in your session and at the login screen, and the
  lid. Persi reads automatic suspend for GNOME and its login screen. On other desktops these rows usually
  say **Unknown**.
- **Restarts.** Whether the system is waiting for a restart, and whether a disk asks for a passphrase
  before startup. If it does, the row says **Review** and a restart needs a person there. If
  Persi cannot see how an encrypted disk is opened, for example by a security chip, it says
  **Unknown**.

### On the device you take with you

- **A sign-in lasts 7 days.** Persi ends every sign-in after 7 days, and using the app does not
  extend it. The app warns only in the last 24 hours: the account button shows the time left, and a
  banner follows 2 hours before the end. Choose **Sign in again now** and use the same account. That
  keeps your saved machines. The choice appears only in those 24 hours, so on a longer trip it comes
  up while you are away: take what you need to sign in with you. Do not use the ordinary sign-out to
  start the 7 days again, because it removes the machines you reach through Persi.
- **A Mac asks who you are at each open.** Before the Mac app opens another machine's screen, it asks
  for Touch ID, Apple Watch or the account password. This covers a Mac you left unlocked. It does
  not cover other viewers: the app on Windows and Linux, any browser tab and an older Mac app open the
  screen without asking. Lock those devices. See
  [The check on the Mac you view from](#the-check-on-the-mac-you-view-from).

### If you lose a device

Do both steps for every machine the device could reach. One alone is not enough.

1. **Take its screen access back.** From another approved device, open the machine's card in
   Settings > Machines, open **Devices that may open this screen** and press **Take back**. At the machine
   itself, press **Remove** for the device under Settings > Machines > Screen sharing. This deletes
   its permissions, but the device is still approved to use Persi there. See
   [Take a device's access back](#take-a-devices-access-back).
2. **Remove it from the approved devices.** In Persi on that machine, open Settings > Machines >
   **Devices that can use this machine**, open **Allowed** and press **Remove**. This ends its
   sessions, but leaves its screen permissions stored. The list of another machine is not on its card.
   If you are away, open that machine's screen from a device you still have and press **Remove**
   there.

A device you removed can ask to be let in again. Deny it.

### Remote access set up outside Persi

Remote access that you turned on in the operating system, such as Apple Screen Sharing or GNOME Remote
Login, is not governed by Persi. Persi's end dates, **Remove**, **Take back** and session list do not
apply to it. If you lose a device that could use it, change it in the system's own settings.

## Set up a Mac from another device

Only a person at the Mac can turn sharing on and grant macOS permissions. Another device can see
what is missing and ask that person, nothing more.

- **On another device**, open the Mac's card in Settings > Machines. Under its two lines about
  starting work is a screen line, before any view starts. While the screen cannot be viewed it reads
  "You can't view Mac Studio's screen yet". One missing step follows as a sentence; two or more are
  a list in the order they are done, each starting "On Mac Studio: ...". Otherwise it reads "Screen
  sharing: Ready to view and control", or what control still needs, such as "Screen sharing: Viewing
  ready · control needs Device Control and Data Access on Mac Studio". The line reads again every 30
  seconds while the page is visible and when the window comes back to the front. A Mac whose app is
  older than this reads "Update Persi on Mac Studio to see what screen sharing needs there". A
  machine this window is not connected to has no such line: the top of its card says it is offline.
- **The button at the top of the card says the same in short**, also while the card is folded.
  See [View a machine](#view-a-machine).
- **Remind me on Mac Studio**, at the end of the screen line, leaves a reminder in Persi on that
  Mac. The next time its main window is in front, a banner reads "Work laptop wants to view this Mac's screen", says what is
  missing, and has one action: **Turn on…** when sharing is off (the same Touch ID or password check
  as the switch; cancelling it changes nothing), or **Open Screen sharing** when a macOS permission
  is missing. **Not now** closes it for that ask, also after a restart; a later ask shows it again.
  The banner goes by itself once nothing is missing. The reminder turns nothing on, grants nothing
  and starts no session.
- **What the asking card says afterwards.** "Reminder waiting on Mac Studio" (Persi there has it,
  nobody has seen it yet), "Seen on Mac Studio" with the time (a Persi window showed it), "Persi is
  not open on Mac Studio" (its server keeps the reminder for up to 24 hours and hands it over when
  Persi opens; a restart of that server loses it), "Update Persi on Mac Studio first" (a version
  that cannot confirm anything), or "Persi on Mac Studio did not answer" (remind again at once).
  One device can remind a Mac once every 10 minutes, counted from the moment Persi there took the
  reminder; "Already asked" says how many minutes are left.
- **The macOS notification is a bonus.** One quiet notification still goes up per ask, and a click
  opens Settings > Machines > Screen sharing in the main window. When notifications are denied for
  Persi in System Settings > Notifications, or a Focus is on, macOS shows nothing and tells the app
  nothing. The banner in the window does not depend on it.
- **A Linux computer** has no window for a reminder when its screen service hosts, so its card
  offers no reminder: turn sharing on at that machine.
- **At the Mac**, Settings > Machines > Screen sharing has one row per need: the switch, "Show this
  screen" (Screen Recording) and "Control from your devices". Each blocked row says Not allowed in
  macOS and has **Open System Settings**, which shows macOS's own prompt the first time and then
  opens the pane. For Screen Recording the app cannot read whether macOS has asked yet, so it asks
  once (its own first capture attempt, which calls `CGRequestScreenCaptureAccess`), remembers that in a `screen-recording-asked` file in its
  user data folder, and opens the pane on every later press; Reset clears the file. A Mac whose list
  already held Persi before this change gets no prompt on the first press: press again for
  the pane. Screen Recording also has **Quit and reopen**, because macOS applies a new grant
  only after the app restarts. The rows read again every 5 seconds and at once when you come back to
  the window.
- **On macOS 27.3**, adding Persi to the control list takes more steps than a switch: press **+** and
  choose Persi under "Recently Requested" (or drag it in from the helper Persi shows), choose
  **Override System Protections**, confirm each of the five warnings, then **Allow System & App
  Protection Override** and enter the password. The first live view can also bring up "Persi is
  requesting to bypass the system private window picker". Press **Allow** at the Mac.
- **A switch that reads as on but does not work.** First turn Persi off and on again in the
  list. For control, if it is still refused, use **Reset and ask again** or remove Persi with
  the minus button and add it again. Do not remove Persi from Screen & System Audio Recording:
  macOS may not ask again until the Mac restarts. Turn it off and on, then quit and reopen.
- **After an update**, if control worked on the earlier version and macOS refuses it now, the Mac
  shows one notification for that version ("Screen control needs you again"), only while sharing is
  on. The app keeps the last version it saw control allowed on in `screen-control-allowed.json` in
  its state folder, which is the only hint it has: macOS's own list cannot be read by apps.

What a Mac reports: whether sharing is on, whether Screen Recording and control are allowed, the
name its macOS gives the control list, and whether control worked on an earlier version. Nothing
else: no names, paths, devices or history. Only a person's approved device can read it (below).

## View a machine

On another of your devices that is signed in to Persi and on that machine's approved
list, open Settings > Machines and press "View screen" on the machine's card. The button is there
on a folded card too, and says when there is nothing to view:

| The button          | When                                                                                                                | A press                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| View screen         | The screen can be viewed, or the machine has not said. A device that is not approved there is refused in the viewer | Opens the viewer                                          |
| Screen is off       | Screen sharing is off there                                                                                         | Opens the card at its screen line. No viewer, no reminder |
| Can't view yet      | Something else is missing, such as Screen Recording, or Persi is not open there                                     | Opens the card at its screen line. No viewer, no reminder |
| View screen, dimmed | This window is not connected to the machine                                                                         | Nothing                                                   |

"Screen is off" and "Can't view yet" have no border, because they tell a state. Point at one to read
why.

In the desktop app the screen opens in a window of its own, titled "Screen of <machine>". Each
machine gets one window, which remembers its size and place, so you can watch several machines side
by side. Pressing "View screen" again brings that machine's window forward. The arrow beside the
button offers "View in this window", which shows the screen over the app's window instead. A machine
already shown somewhere is brought forward rather than opened twice, because a machine shows its
screen to one viewer at a time. In a browser tab the screen shows over the page.

### The check on the Mac you view from

In the Mac app, every open of another machine's screen starts with the system's own dialog. It names
the machine and asks for Touch ID, Apple Watch or the account password. This holds for the screen's
own window, for "View in this window", for **View again** and for **Take over**.

- Until you pass, no screen-sharing connection is opened and the other machine is told nothing.
- If you cancel, nothing is opened. The viewer says so and offers **View again**.
- One pass is good for one view. A page that reloads while the dialog is up gets no view from it.
- **Only the Mac app asks.** Persi on Windows and Linux and a browser tab, also one on a Mac, open the
  screen without this check. So does a Mac app from before this check.
- **The other machine cannot verify it.** The check protects a Mac you left unlocked. What a device
  may see is still decided at the machine being viewed.

### What happens at the machine

What happens at the machine being viewed:

- A prompt appears: "Work laptop (ID 7F3A) wants to view this Mac's screen", with Deny, Allow once
  and Always allow this device. The name is the one you approved that device under, not what the
  device calls itself now. Each Allow asks for Touch ID or your password, and the system's dialog
  says which of the two you are allowing and for which device. Read it. No answer in 60 seconds is
  Deny.
- The first time a device views this machine, the prompt also shows a 6-digit code. Type it on the
  viewing device. This tells the person at the viewing device that the machine on the other end is
  really this one. Nothing is shown until the code matches. Three wrong codes end the attempt.
- While the screen is being viewed, a banner stays on every display with the device's name, the
  time it has been viewing and a Stop button. If the banner cannot be shown, nothing is shown to
  anyone.

A device that is denied, left unanswered, gives up or sends a wrong code three times in 10 minutes,
after a person here was asked, is not asked about again for 10 minutes.

"Always allow this device" lets that device in later without a prompt. Such a grant ends 30 days
after its last use, and you can remove it on the machine's card at any time. Removing it also makes
the next view a first time again, code included. Another of your approved devices can
[take it back](#take-a-devices-access-back) too.

A session ends after 2 hours, when you press Stop or End, when the viewing device goes quiet for
2 minutes, when the device is removed from the approved list, when its sign-in ends, when sharing
is turned off, or when the app quits. One device views at a time.

It can end well before 2 hours. The viewing device's session on that machine normally lasts 1 hour,
and a view does not extend it. The viewer shows the time left, as "Ends in", until whichever comes
first. It counts on its own clock, so a wrong clock on either side does not change it. An older
version on the viewing device or the machine shows the 2-hour limit only. When a view ends this way,
press **View again**.

### Take a device's access back

Any of your approved devices can see who may open another machine's screen without asking, and end
that, on a Mac and on a Linux computer. It can only take away. Nothing here turns sharing on or gives
a permission.

1. Open the machine's card in Settings > Machines and open **Devices that may open this screen**. Each
   device is listed with what it may do: View, Control, Unlock and, on Linux, Login screen.
2. Press **Take back** and confirm. All of that device's permissions go at once, and a view it has
   open ends. There is no way to take back only one of them from here.

After that, a person at the machine must allow the device again, with the 6-digit code. This holds
for the device in your hand too: if you take back its own access, you are locked out until somebody
is there. The machine lists it under **Recent sessions**, with the device that did it.

| What you see            | What it means                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| Access taken back       | The machine deleted the permissions and saved that                                               |
| Refused from now on     | Its server refuses the device at once. The permissions are deleted later                         |
| Not taken back for good | The server could not save the refusal, so a restart there may let the device in again. Try again |
| Not confirmed           | The machine did not answer, so the device may still have access. Try again                       |
| Nothing was taken back  | The machine did not accept the device you are using                                              |

- **The app there is closed or too old.** The machine's server refuses the device from that moment,
  also after a restart of the server. The device stays in the list as "Refused. Waiting for Mac Studio
  to delete its permissions." until the app, or the screen service on Linux, is back or updated. While
  the machine cannot say which devices have access, the list shows its approved devices instead.
- **The list of refused devices is damaged.** The server cannot tell whom it had to refuse, so nobody can
  view the machine. A person there turns screen sharing off and on again, which starts a new list.
  Check the devices under **Screen sharing** first: the damaged list may have held one to remove.
- **The machine cannot be reached at all.** The device keeps its access until you reach the machine
  and take it back then. Nothing is queued on the device you are using. Nobody can view a machine that
  is off or offline, but the device can when it comes back.
- **The server there is too old.** The card says to update Persi on that machine first.
- **Sharing is off on a Linux computer.** Its card does not show the list, and no device can view it.
  The stored permissions count again when somebody turns sharing on.

Only a person's approved device can read the list or take access back. Agents, worker grants,
management keys, pairing codes and the local command line are refused. A lost device that is still
approved can do it too, which is one more reason to remove it from the approved devices.

## Unlock your Mac from another Mac

Use the installed Persi desktop app on a device linked to one of your machines.
Browser tabs and phones cannot unlock a Mac. Both Macs need a version that supports
remote unlock. Other viewers continue to see “This Mac is locked” without a picture.

### Before you leave the Mac

1. In System Settings > Privacy & Security, allow Persi in **Screen & System Audio Recording**
   for viewing and **Accessibility** for control. These permissions apply to this Mac.
2. Allow the device to view and control the Mac. Choose **Always allow** for viewing if you
   want to start a session while nobody is there to approve it.
3. Check **Can unlock this Mac** in the control prompt. It starts checked. For an existing
   control grant, open Settings > Machines > Screen sharing on the Mac being viewed and
   turn on **Can unlock** for that device. Confirm with Touch ID or the Mac's password.
   Existing grants keep their earlier limits until you turn this on.

Grant access only to a device you trust. The login password can also open the keychain and
FileVault. **Can unlock adds no protection beyond that password.** Someone already controlling
your desktop who knows the password can type it in the system prompt that enables this option.
Turning the option off needs no password. Removing control or the device also removes this
permission. It expires after 30 days without use.

### When the screen is locked

Open the view and select **Request control**. Your saved control permission works while the
screen is locked. In the **Locked** panel, enter the Mac's login password and select **Unlock**.
Persi clears the field on submission. The installed app sends a padded, sealed record to the Mac,
where macOS checks the password. The limit is 200 UTF-8 bytes. Persi never saves the password
or puts it on the clipboard. If the active session or password screen changes during entry,
the helper stops.

You can also choose **Send keys directly**. Keys can wake the display or dismiss a screen saver
even if the picture is unavailable. Clicks require a visible lock-screen picture. Actions and
**Type text** stay off. Return counts as a failed attempt if the Mac is still locked after
5 seconds. Unlock accepts one submission every 10 seconds. After 3 consecutive failures,
Persi pauses both methods for this device for 15 minutes. macOS can impose its own limits.

This works only for your current signed-in session. It cannot wake a sleeping Mac, unlock
FileVault before startup, sign you in for the first time or access another user's session.

### When control ends

After an unlock, the banner on the Mac names the device that unlocked it. If the banner
cannot appear within 2 seconds, Persi ends the session and tries to lock the Mac immediately.
A successful Unlock or the Mac becoming unlocked while remote lock-screen input was enabled
counts as an unlock for this session, even if someone at the Mac entered the password.

**End**, **Stop control**, a disconnection, silence or the session time limit starts a 45-second
reconnect window. Unless the same approved device reconnects, Persi then tries to lock the Mac. Choose
**End and leave unlocked** to keep it open. **Stop** on the Mac also leaves it unlocked.
Revoking access, turning sharing off, losing the banner or quitting the app triggers an
immediate lock attempt. The helper also tries to lock on unexpected exit after an unlock. Persi checks
the result after 2 seconds. Check the session list for a failed re-lock and lock the Mac
yourself if needed.

The session list records grant changes, attempts and outcomes. Viewer receipts omit key
counts and input timings for lock-screen input.

## Share a Linux computer

The Linux controls cover viewing, control, unlocking and access to the login screen. A small system service does this, so it is built to work while the Persi window is
closed. A live test of viewing, control, unlock and sign-in after a restart on a released build is
still open, so test your computer while you are at it. The parts above about viewing, the 6-digit code, grants and time limits apply here too. This
section says what is different.

### What it needs

- Persi installed from the [`.deb` package](../user/install.md#linux), on a system with systemd. The
  AppImage cannot install a system service, so it can only view other machines.
- A display that is connected. GNOME on Wayland is the desktop this was built and measured on.
- An administrator password for this computer, typed in the system's own dialog.
- Persi's [background service](../user/background-service.md), if you want to connect while the Persi
  app is closed or before anyone has signed in.

### Turn it on (Linux)

1. Install or update the `.deb`, then sign out and in once. The part that shows the prompt and the
   banner starts when you sign in.
2. Open Settings > Machines > Screen sharing on that computer and turn on "Screen sharing".
3. Enter an administrator password in the system's dialog. A click alone never turns it on. If the
   system would approve without asking anyone, Persi refuses.
4. From another device, open the view. At the Linux computer, choose **Allow once** or **Always
   allow**, then authenticate in the system's dialog. It names the device and the permission, and says
   whether it is for this once or from now on. Read it.
5. Compare the ID in that dialog, four groups such as `7K3Q-ABCD-EFGH-JKMN`, with the one the viewing
   device shows while it waits. The ID is made from the device's own key. The name beside it is only
   what the device calls itself. If the IDs differ, deny.
6. The first time, type the 6-digit code from the Linux screen on the viewing device within 60 seconds.

The package installs this turned off, and an update never turns it on. It works for one user of the
computer at a time: the one who turned it on.

Each of these is a permission of its own, and each new one needs the system's dialog at the computer:
view, control, **Can unlock this computer**, and **Can sign in at the login screen**, which is off
until you turn it on for a device. Removing a permission needs no password and takes effect at once.

### What to expect in each state

| The Linux computer                        | Picture                                               | Keys and pointer                                    |
| ----------------------------------------- | ----------------------------------------------------- | --------------------------------------------------- |
| Unlocked, you are signed in               | Yes, with a banner that names the device and has Stop | Yes, with the control permission                    |
| Locked                                    | Yes, for a device with **Can unlock this computer**   | Refused. The Unlock panel takes your login password |
| Display asleep                            | None exists. Opening the view wakes the display       | Yes, once it is awake                               |
| Login screen                              | Only with **Can sign in at the login screen**         | The same                                            |
| Another user's session, or a text console | Never                                                 | Never                                               |

**Unlock.** Enter your login password in the viewer's **Locked** panel. The system checks it. Persi
does not type it into your session, store it or log it. After 3 wrong passwords that device waits 15
minutes, also if the service restarts. After a remote unlock, Persi tries to lock
the computer again when the session ends, once the same device has had 45 seconds to come back. Check
that it locked. On Linux, **Stop** at the computer is designed to try the lock at once. Locking after a
crash of the service is not proven. If somebody unlocks it at the computer instead, it stays unlocked. On a Mac, Stop leaves it
unlocked.

**Login screen.** What you type there goes to the login screen itself, so its keyboard layout counts,
and it can differ from yours. No banner is possible there: a person at the computer sees what happens
on the display, but not who is connected. After you sign in, nothing is shown until the banner is up.

**Shortcuts.** Command on a Mac you view from arrives as Control.

### What cannot work

- **A disk passphrase before startup.** A computer that asks for one waits for a person at it. No
  service runs yet.
- **No display attached**, or one that is unplugged. There is nothing to show.
- **Another user's session.** Only the user who turned sharing on.
- **The pointer on a rotated display.** The picture and the keyboard work. Clicks and scrolling do
  nothing, because Persi does not guess where they would land.
- **The AppImage.**
- **Not proven yet:** NVIDIA graphics, computers with two graphics chips, HDR, several displays,
  desktops other than GNOME on Wayland, the login screen right after a restart, and a full sign-in
  there. They may work. Try yours while you are still at the computer.

### How it is protected on Linux

- **Two programs share the work.** A small native one reads the display, acts as a keyboard and
  pointer, and asks the system for approval. It is the only part with special rights, and it takes no
  connections from the network. The session rules, the grants, the keys and the session list belong
  to an account of their own, `persi-screen`, which cannot sign in and has no special rights.
- **The Persi app only draws.** It can show the prompt, refuse and stop. "Allow" there only opens the
  system's dialog, and that dialog decides. A program that pretends to be the app gets no picture,
  sends no keys and changes no grant.
- **Persi's server only passes sealed bytes on**, as on a Mac. The service proves itself to it with a
  key that opens nothing else.
- **No picture and no input without a banner** while your desktop is unlocked, unless a program of
  yours interferes (see below). While nobody is
  viewing, the service takes no pictures.
- **Only your own session.** The service checks who is signed in before and after each picture and
  before input. When the session changes, it waits for the new one's first picture, because a display
  can keep showing the last one's for a few seconds.

### What it does not protect against on Linux

- **A program that can use sudo without a password.** It is an administrator already. It can read the
  screen, change the grants or replace the service, and no design prevents that. Settings warns when
  it finds this. Membership of the `docker` or `lxd` group is much the same. Settings does not check
  for it.
- **A program of yours that fakes the lock.** The system lets any program you run say that the screen
  is locked. If one does, a device you already allowed to view and unlock can see your desktop
  without the banner. The program gains nothing else: while the screen counts as locked, keys and
  clicks are refused, no password is typed anywhere, and no new device gets in.
- **A program of yours that pretends to be the banner.** It can say that a banner is up when none is.
  A device you already allowed can then see your desktop, and use it if you allowed control, without
  a banner on the screen. The program itself gets no picture, sends no keys and lets no new device in.
  It can also keep sharing from working, by stopping the parts that draw.
- **A program of yours that imitates a dialog.** It can draw a window that looks like the system's
  password prompt, as it could without Persi. It can also press Stop or Deny.
- **GNOME's overview covers the banner.** The banner sits above ordinary and full-screen windows, but
  while the overview is open GNOME hides it. The session goes on.
- **A desktop that is very slow to start.** Pictures and input wait until the banner is drawn and the
  desktop has had 1.5 seconds to show it. Persi does not look for the banner on the screen itself, so
  a desktop that takes longer than that can be shown for a moment before the banner appears.
- **A person who approves without reading**, as on a Mac.

### After an update, and how to undo it

Updating the package ends a running session. A computer that was unlocked from another device locks
first. If sharing was on, the service then starts again with your devices kept.

- **Stop one session:** press Stop on the banner.
- **Take a permission back:** Settings > Machines > Screen sharing, on that computer. Turn off the
  permission, or press **Remove** for the device.
- **Turn sharing off:** turn off "Screen sharing" there, or run
  `pkexec /usr/lib/specwithcode/persi-screen-broker disable`. The service stops and stays off after a
  restart.
- **Remove everything:** `sudo apt remove studio` removes the app and the service, and deletes the
  allowed devices and keys. The empty `persi-screen` system account stays, as is usual on Debian and
  Ubuntu; `sudo userdel persi-screen` deletes it. If you install Persi again, sharing starts off.

If the service does not answer, `systemctl status persi-screen-host` and `journalctl -u persi-screen-host` say
why.

## What the viewer gets

A picture of one display at a time, only when the screen changed, with the pointer drawn on it. No
sound, no clipboard and no files. A view-only session sends no typing and no clicks; for those, see
[Control the machine](#control-the-machine).

When both ends run a release newer than 1.0.460, the picture is sized to the viewer's window and its pixel ratio
(at least 640 and at most 2,880 pixels on the long edge, never more than the display has), and the
machine looks again every 100 ms while the screen changes, every 330 ms once it is still. One
picture is on its way at a time, so a slow link gets fewer pictures, never a backlog. "Low bandwidth"
in the viewer's header caps the picture at 1,280 pixels and encodes it rougher, for a phone hotspot
or a hotel network. The pulse button shows the frame rate, the size of the last picture and the
time from the start of its capture to the viewer's confirmation, measured on the machine's own
clock.

From 1.1, the machine looks again as soon as the viewer has received a picture that is still
changing, instead of waiting for its next look, and 16 ms after it reads input from a device that
controls it. While controlled, the quick looks come every 50 ms. The pulse button also shows the
time spent preparing the picture before its encode, input to picture (the middle and the slow end,
from the press or click itself, so the wait to send counts, to the first picture drawn that the machine looked at after reading
it, on this device's clock) and the way the view travels: `relay` (the hosted Connect relay),
`lan`, `tailnet` or `loopback`.

When a view ends, the desktop app on the viewing machine writes one line to
`logs/screen-share-sessions.ndjson` in its data folder: the route, frame rate, frame sizes, the
capture, prepare, encode, confirm, draw and input-to-picture times (middle and slow end), how many
keys were pressed, and how many while the machine said typing was off, by why. Numbers and states
only: no picture, no typed text, no names. The app keeps a line for each view from the moment it accepts it, and the viewer hands it its
numbers so far every 2 seconds, so a window that closes or crashes before its last word arrives
still leaves its line, at most 2 seconds short. The file is capped at 512 KB; the older one is kept as `.1`.

An older viewer or an older machine gets what 1.0.443 gave: up to 1920 pixels, at most one picture
every 330 ms. The machine says what it supports inside the sealed session, and neither end sends
the other anything it does not know.

The card of the machine being viewed keeps a list of recent sessions: which device, when, for how
long, and how it was allowed or why it was refused. Pictures are never kept.

## Control the machine

When the Mac offers control, a live view shows **Request control**. The Mac then shows "Work
laptop (ID 7F3A) wants to control this Mac" with **Deny** and **Always allow control**. Always
allow asks for Touch ID or the account password at the Mac. After that the device can control the
Mac with nobody there, until 30 days after its last control session or approved view from the linked app. Allowing a device to view never lets it
control, and a control grant never lets a device view without the view rules above. Removing a
device in Settings removes both.

While a device controls the Mac:

- The banner reads "Work laptop (ID 7F3A) is controlling this screen", and **Stop** ends control
  and the view.
- Pointer and scroll over the picture go to the Mac. Keys go to it only while the picture area has
  focus; the area then has an amber edge and the viewer says so. Control+Option+Escape gives the
  keyboard back to this window, so Tab reaches the buttons again. **Stop control** goes back to
  viewing, and a grant that crosses it on the way does not bring control back.
- Computer use on the Mac pauses, so an agent and a person never move the same pointer.
- Every key and click reaches the Mac: browsers, password fields on web pages and in apps, macOS
  secure input and system prompts included (the owner's decision of November 30, 2026, which
  replaced 1490 D-04). The [lock-screen rules](#unlock-your-mac-from-another-mac) apply separately
  under D-19. A Mac on an app from before D-17 still stops typing
  in browsers, password fields and system prompts, and the viewer says to update it.
- Every key and button held is let go when control ends, the view ends, the viewer leaves or goes
  quiet for 5 seconds, the picture moves to another display, or the window loses focus.
- Scrolling behaves like a trackpad on the Mac. The page sees no trackpad phases, so the viewer
  reads them from the wheel events: a trackpad scroll, with the momentum this device adds after
  it, is posted on the Mac as one gesture that begins, changes and ends (after 120 ms with no
  wheel event), so pages there can rubber-band, and browsers that turn a phased horizontal scroll
  into back and forward can do so (checked by reading the events back, not yet in real apps).
  Fractions of a pixel are kept, not rounded away. A notched wheel sends whole steps. A pinch
  (Chromium's wheel event with ctrlKey but no Control key held) is posted as the system's magnify
  gesture; macOS has no public way to make one, so an app that ignores it does not zoom. A gesture
  the viewer stops telling about is ended on the Mac after half a second, and with every let-go.
  A Mac older than this sends and reads pixels only.

Control needs Persi turned on in the Mac's list of apps that may control it
(System Settings > Privacy & Security > Device Control and Data Access on macOS 27; Accessibility on
older macOS) and the input helper in the app. macOS 27.3 titles the same list "System & App
Protection Override", which the app does not name yet. The Mac says which name its macOS uses, so the viewer
names the list as that Mac shows it; a Mac older than this gets both names. While a view is live
the Mac checks every 3 seconds whether control could work, and tells the viewer why not:
**Request control** shows disabled with "On Mac Studio: turn on Persi in System Settings >
Privacy & Security > Device Control and Data Access", or asks to update the app there, and turns on
by itself once it can (within about 15 seconds: a grant this app does not see yet is checked in a
new process at most every 10 seconds). Asking while it is blocked answers at once; nobody at the
Mac is asked.

macOS ties the switch to the build of the app that first asked. A switch made for another build (a
local development build, an older copy signed another way) can read as on while this app is still
refused, so the viewer and Settings both say so and give the fix: turn it off and on again, then, if
control is still refused, remove Persi from the list with the minus button and add it again
with the plus button. Settings > Machines > Screen sharing
on the Mac has **Open System Settings** and **Reset and ask again**, which clears the app's own
entry and asks macOS again. Keys are sent as physical keys
and typed with the Mac's own keyboard layout.

A key or a mouse button goes to the Mac at once, in the order it was pressed: it never waits for the
next send and is never folded into another key. Pointer moves are sent about 30 times a second and
folded between sends, and the moves waiting when a key or button comes go first, in the same record,
so a click lands where the pointer was. The viewer sends at most 96 records a second, below the 120
the Mac reads; past that a key waits for the next send, still in order, instead of being dropped at
the Mac. While the picture area holds the keys, the viewing Mac's own input method (Japanese,
Chinese, Korean, dead keys) has nothing to compose into: the area is not editable, the page's text
selection is dropped when it takes focus (a text field focused earlier would otherwise keep it), and
composition and text events stop there. The physical key goes, and the controlled Mac's input
method composes. The headless fixture checks this with Chromium's own composition and text calls.

### Typing as characters, and Type text…

A Mac on the app from November 30, 2026 also announces `text`. Against such a Mac the **Keys** menu
has a choice, kept per viewer: **As keys, with {machine}'s layout** (the default) or **As
characters, with this device's layout**. As characters, a key that types one character on the
viewing device's layout (one character as a person sees it, even when the browser composed it from
several code points, such as U+1E0D U+0307), with no Command or Control held, goes as that text,
and the Mac posts it
with `CGEventKeyboardSetUnicodeString` as one key-down and key-up pair with no key code and no
modifier flags, whatever its own layout. Everything else still goes as a key: shortcuts with
Command or Control, Space, Return, Tab, Delete, Escape, arrows, F keys, and Option chords that type
no character. While an Option+Tab chord holds Command on the Mac, keys go as keys under it, so Q
quits the app picked in the switcher. If the Option release was missed (the window lost focus),
the next key's own modifier flags end the chord first, so that key goes as its character. Shift and Option themselves go as keys, so Shift+arrow still
selects. Characters come
from the browser's `key` value, so the viewing device's dead keys work as the browser composes them
(Option+E then E gives é where the browser reports é). The viewing device's own input method
(Japanese, Chinese, Korean) cannot compose there: the picture area is not editable, so composed text
is never available. For those, type as keys and let the Mac's input method compose.

As characters, the desktop app's Mac shortcut capture stays off, and its switch says so: the
capture tap sees physical keys only, so it would send this device's keys by position and type the
Mac's layout instead. Command+Tab and Command+Space then act on the viewing Mac; send them with the
**Keys** menu or Option+Tab, or switch back to keys.

**Type text…** in the same menu opens a box. Text written or pasted there is typed on the Mac as
characters when **Type** is clicked, as Jump Desktop's "Paste as keystrokes" does. It is not
clipboard sharing: the clipboard is never read, and only what is in the box is sent. While the box
is open the window's own shortcuts come back, so Command+V pastes into it, and no key goes to the
Mac. Line breaks go as Return and tabs as Tab; other control characters are dropped. The text goes
in records of at most 4 events, each text event at most 20 UTF-16 code units and never splitting a
character. One record is out at a time: each carries its run and place (`typing`), the Mac answers
each with `typed` once its helper typed it whole or refused it, and the next goes only after a
typed answer, at least 50 ms after the last and never while other input waits in the viewer's
queue. Progress counts only what the Mac confirmed, and the run is done only once it confirmed the
last record. The Mac types a record whole or stops at its first refused event, so the text never
has a hole: a record past its 120 records a second, out of order, after a lock seen during the run,
or one its helper dropped for waiting over a second is refused out loud, never in silence. A
refusal, a record the viewer could not send, or no answer within 5 seconds stops the run and says
so. **Stop**, closing the box, the end of control or a lock stops the rest for good, including a
record still waiting in the viewer's queue (behind a picture being drawn): it is not typed after
an unlock. A record still being encrypted when Stop is clicked is taken back too: an empty input
record goes in its place under the same record number, so the records after it still open in
order, and the text never leaves the viewer. On the Mac, the helper drops every numbered record
it holds once it reads the Mac locked, or once the app tells it the run stopped for a lock, so a
record queued before a lock is never typed after the unlock. A record that waited through a lock
is never answered as typed. A refusal says how many of the record's events were posted
(`posted`), so the viewer reports the characters the Mac confirmed; when it does not say, the
viewer says that part of the last few may have been typed. At most 10,000 code units are typed at once.

The Mac checks every event and drops text that waited over a second. **Type text** always
stops on lock. Individual characters sent as direct keys follow the lock-screen rules. A `text` event holds 1 to 20 UTF-16 code
units (`SCREEN_SHARE_TEXT_MAX`; macOS takes at most 20 in one key event), well formed, with no
control character. Anything else ends the session, as any malformed record does. A viewer sends
text only to a Mac that announced `text` and whose controlling state says `text`, which the Mac
sets only while the helper running there said in its ready line that it posts text. It drops text
from a record for any other: an older Mac ends the session on an event it does not know, and a
helper built before `text` (a mixed development build) would lose it. Against an older Mac both menu items are disabled
and the menu says to update Persi there. An older viewer never sends text and ignores the
newer fields.

The Mac's helper tells its input source when control starts and whenever it changes: the name its
macOS shows (`TISCopyCurrentKeyboardInputSource`, in the Mac's own language) and what its keyboard
layout types on 16 sampled keys with no modifier (`UCKeyTranslate`). Each controlling state carries
both. The viewer reads its own layout for the same keys with `navigator.keyboard.getLayoutMap()`
where the browser has it. While typing as keys, when the same keys type other characters on the two
sides, a line under the Keys bar says so, for example "Mac Studio types with ABC, this device uses
Russian: these keys type qwerty there and йцукен here.", with **Switch to characters**. Names are
never compared: ABC and U.S. type the same and say nothing. When the viewing device's layout cannot
be read, the line names only the Mac's input source.

A Mac on the app from November 30, 2026 also takes the keys older ones lacked (Help, the numeric
pad's Clear, F20, the Japanese and Korean input keys, the context menu key), keeps Caps Lock as it is
on the viewing device (one tap there per lock change, also from a Windows or Linux viewer), marks a held key's repeats as repeats, and sets left and right modifier bits
the way a real keyboard does. Letting go of the last Command lets go of the keys pressed while it
was held (macOS gives no key-up for the C of Cmd+C); a key held from before Command stays held, on
the viewer and in the Mac's helper alike. A browser cannot tell Cmd+C let go in that order from
Command let go first with C still held, so in the second case C goes up with Command (a known
limit). Only the viewing device can tell a held key from a key-up
it missed, so it decides: with anything held and nothing else to send, it sends an empty record
every 2 seconds and the Mac keeps holding it (a letter with key repeat off, a long drag); each such
record also keeps the Mac's helper from ending for want of commands. The
viewer lets go of what it holds when the window or page loses focus, when the picture loses the
pointer, and of any modifier or button the browser reports as up on a key, pointer or wheel event,
before that event's own input. A browser says nothing about whether a letter is still down, so a
letter whose key-up the browser lost (focus staying on the picture) stays down on the Mac until
that key is pressed again, the picture loses focus, or the keys are let go (a known limit; the Mac
does not repeat it).

With the Mac shortcut capture on (the desktop app on a Mac, Accessibility granted, keys not as
characters), the capture also reads the viewing Mac's own keyboard (`CGEventSourceKeyState`, the
hardware state) for the keys it sent down. Every 250 ms while anything is held it looks, and a key
two looks in a row find up goes up on the Mac: its key-up was missed (a quick tap included, since
the press itself is the evidence). A key held stays held however long, and a sampled key-up never
overtakes a key event the capture had already queued. While the capture is on, a Command the
browser reports up on a pointer or wheel event goes up on the Mac at once, but the keys pressed
under it wait for the capture's own Command key-up, which says which are still down. Shift,
Control, Option and buttons the browser reports up go up before that event, as without capture.
Pointer events and the capture's key events reach the viewer separately, so a click made in the
few milliseconds before the capture's own events arrive is ordered by its flags, as before this
change: Cmd+V followed at once by a click can send V without Command, and Cmd+Shift+Z can lose its
Shift (a known limit; a common event order with the capture is a follow-up). At
the last Command's key-up the capture says which other keys are still down: those stay held on the
Mac (Command let go before C), and the rest pressed under Command go up as before. A Mac from
December 1, 2026 names `held_keys` and reads `keepPressed` on that Command key-up, so its helper lets go of
nothing more; an older Mac still lets go of every key pressed under Command, and the viewer does
too. When the capture starts, Command, Shift, Control and Option still held on the viewing Mac go
down on the Mac too, so a shortcut started before the picture had focus still has its modifier.
Losing focus still lets go of everything: past that the viewer hears no key-up. Without the
capture (characters, the switch off, no Accessibility, a browser), the browser rules above stay.
If the viewer goes quiet for 5 seconds, the Mac lets go of everything. From
asking for control until control ends, the viewer window's own menu shortcuts (Cmd+Q, Cmd+W,
Cmd+H, Cmd+M) stand aside; control shows as started, and input is sent, only once the app confirmed
it, so they reach the Mac instead of closing or quitting anything on the viewing device. If the app
could not set them aside, input is sent anyway and the viewer says Cmd+Q and Cmd+W still act on
it. The window gets them back when control ends, when the page reloads or goes to another page, or
when its renderer crashes. A
viewer sends the newer keys and fields only to a Mac that announces them (`keys2`).

A Mac on the app from December 1, 2026 also takes the Fn (Globe) key (`fn`): it is held like a
modifier, and keys pressed while it is held carry macOS's Fn flag. Whether a browser reports Fn at
all depends on the browser and keyboard; with "Mac shortcuts here" captured, the Mac's own key tap
reports it. When the Mac reads a modifier from its own keyboard, a keyboard that sets only the
shared Shift (or Control, Option, Command) flag with no left or right bit counts as the left key.

The viewer reads what the Mac sends in the order it came. When it falls behind (a picture still
being drawn), a picture that a newer one already replaced is confirmed and not drawn; nothing
else is skipped. If more than 64 MB waits to be read, the view ends instead of growing. A refused
Apps list ask (it waited too long on the Mac) is asked again after 2, 4 and 8 seconds while control
lasts.

Without Mac shortcut capture, Command+Tab and Command+Space act on the viewing Mac. To reach the controlled Mac's switcher, hold Option and press Tab there (Option+Tab
is sent as Command+Tab, Shift+Tab goes back, letting go of Option sends the Command-up that picks the
app, and a Command still held then goes down there again), or use the Keys bar.

Command+` ("Move focus to next window", which switches between the windows of the front app, for
example Chrome profile windows) is a macOS shortcut too. Typed on a viewing Mac it reaches the
controlled Mac only while the desktop app's Mac shortcut capture is armed: the viewing Mac has
allowed Persi in Accessibility, the switch is on and the picture has focus. The chip under the
header says which of these is missing. Without the capture it moves between the viewing Mac's own
windows; there is no Option chord for it, since Option+` is the grave dead key. Use **Next window**
on the Keys bar then.
While controlling a Mac that announces `actions`, the bar under the header has Dock, Mission Control,
Apps, Spotlight and Desktop, a **Keys** menu (switch app, Force Quit, Screenshot, the menu bar,
Control+Option+Escape, Lock screen, let go of all keys), and the Mac's open apps as icons, the front
one marked. A Mac that also announces `window_keys` (the app from December 19, 2026) adds **Next
window** to the bar and **Next window (Command+`)**, **Previous window (Command+Shift+`)** and **App
windows (Control+Down Arrow)** to the menu: the Mac presses its default shortcut for each, on virtual
key 50 for the grave key whatever its layout, so a Mac whose shortcut was changed or turned off in
System Settings does nothing. Both Macs need that version; against an older Mac the three are not
shown and never sent. A click on the bar or a pick in the menu leaves the keyboard on the picture,
so the capture stays armed and the next typed shortcut still goes to the Mac. Each sends one named action, refused on a locked Mac (each press reads the lock): the Mac presses its own shortcut (Control+F3 for the Dock,
Control+F2 for the menu bar) or opens Mission Control or Apps; nothing changes a setting there. A
click on an app brings it forward, and the bar says so when it did not come forward.

To reveal an auto-hidden Dock at the bottom of the Mac's display, move the pointer to the bottom
edge of the picture. This also works when the picture fills the window. Move up to point at an icon.

When a display is added or removed on the Mac, the viewer's display list follows within a second.

### Switch Spaces on a remote Mac

While controlling an unlocked Mac, point at **Spaces** or another shortcut button and swipe
sideways with two fingers. Each swipe moves one desktop or full-screen app in the direction of
scrolling. You can also click either arrow beside **Spaces** or choose a direction in **Keys**.
The **Desktop** button still shows the desktop.

The gesture works in a window and in full screen. Scrolling over the picture goes to the
remote app. Scrolling over open app icons moves through that list. The three- or four-finger
system swipe stays on the Mac in front of you.

Both ends need a version with `space_keys` for the new controls. They work without shortcut
capture or a new permission. With an older Mac, click the picture and wait for the chip to say
that Mac shortcuts go to the other Mac, then press **Control + Left Arrow** or **Control + Right
Arrow**. Capture requires Accessibility on the viewing Mac.

The arrows, swipe and menu send the same default shortcuts. At the end of the row of Spaces,
or if the remote Mac has changed or disabled these shortcuts, the picture may stay put.
Choose **Mission Control**, move the pointer to the top of the remote picture and pick a Space.

## How it is protected

- **The app at the machine decides.** The switch, the list of devices always allowed, the
  machine's screen-sharing key and the session list live in the desktop app's main process, in a
  file sealed with AES-256-GCM under a key that macOS keeps. The server on that machine only checks
  who is calling and passes bytes on. There is no RPC method, no MCP tool and no other HTTP route
  for any of it, except four routes that answer only a person's approved device: readiness, the
  setup ask, the list of devices with access, and taking one device's access back. They read
  states, put a notification up at the Mac, or take access away. None can give any. `apps/server/src/screenShare/noAgentPath.test.ts` checks the MCP tools, the RPC
  methods and the routes for screen sharing's names and paths; a path added under another name
  would pass it, so adding one is a review matter too.
- **Only a person's approved device may view.** The viewing socket is refused for agent threads,
  worker grants, outside MCP clients, management keys, pairing codes, the startup link and the
  local command line (`apps/server/src/auth/personDevice.ts`). The device signs each session with
  the key that was approved, and before that it has to answer a number from the server with that
  key. A copy of the device's sign-in ticket without the key opens nothing, uses up none of the
  device's tries and is never told to the app.
- **Only the machine's own app may host.** Its socket must come from the machine itself and prove
  itself on every connection, with a proof the app's own window never holds, renewed every few
  minutes and checked again when a viewer opens and every minute while one is viewing.
- **The picture is sealed end to end.** Each session has its own keys (X25519, HKDF-SHA256,
  AES-256-GCM). The relay in between, Cloudflare's edge and the server on the machine carry only
  sealed bytes. The machine signs the handshake with its screen-sharing key; a viewer that has
  saved that key refuses any other and says the key changed. For a viewer open in a browser tab
  this holds as long as the page's own code arrived unchanged (see below).
- **The server keeps its own limits** whatever the app does: a deadline for the handshake, a
  longest session, a limit on how often one device may ask, and a small size for anything a viewer
  sends. One WebSocket message is still read whole before its size is known, up to the server's
  general limit of 100 MB; a message over screen sharing's own limits then ends the session.
- **Control is a second permission.** It is asked for inside a live, sealed view, only from a
  machine that offers it, with its own prompt and its own grant. The banner says "is controlling"
  and the session list records it before the first desktop event. A locked start defers the
  banner until unlock. The helper in `native/screen-control/main.swift` accepts commands only
  over the pipe from the app. It checks the console session before each press, move and gesture.
  An unreadable session, a different console user or an incomplete login blocks all presses.
  Gate 2 blocks at every lock. Gate 3 requires explicit permission from the host to accept
  lock-screen input, and a separate signal that the viewer has drawn the picture before clicks.
  The helper releases held buttons when that signal goes away. Stale presses are dropped after
  a second. Releases still go through. The queue holds up to 256 lines.
  During reconnect grace the helper stays alive with input disabled. After an unlock it tries to
  lock on a closed pipe, termination signal or 2 minutes without a command, unless disarmed.
- **Computer use on the viewing machine pauses** while the app shows another machine's screen, so
  that screen does not end up in a thread's screenshots. Every view is counted on its own, and a
  screen's own window counts from the moment it opens until it closes, so closing one of two views
  does not resume computer use while the other is still on screen.

## What it does not protect against

- **A program already running as you on the machine being viewed.** It can already take
  screenshots with the permissions the app holds, and it could run code as the app. The prompt,
  the banner and the session list tell you what remote devices and people did, not what local
  programs do.
- **A person who authenticates without reading.** A synthetic click can press Allow so that the
  system's dialog appears. The dialog names the device and the choice; approving it with Touch ID
  is the decision.
- **Passwords typed from the viewing device.** Keys typed under control reach any field on the
  Mac, password fields included. They travel inside the sealed session like every other input
  record, but the viewing device itself (its keyboard, its other apps) sees them as it would any
  typing there.
- **An older copy of the app's file put back by a local program.** A grant you removed could
  return that way. Sealing stops the file being edited by something that cannot run code as the
  app; it does not stop an earlier copy being put back.
- **A viewer that does not ask who is there.** The Touch ID check runs only in the Mac app, on the
  Mac you view from. The machine being viewed cannot tell whether it ran. A program that acts as the
  app there is not stopped by it.
- **What happens on the viewing device.** A viewer open in a browser tab cannot stop something
  else on that device from taking a screenshot of it.
- **A browser-tab viewer whose code was changed on the way.** In a browser the viewer's code
  comes through the same network edge as the picture. An edge that rewrote that code could make
  the tab accept another machine's key or skip the code check. The installed app carries its own
  code and has no such limit.
- **Someone on the network path making it fail.** The relay and the edge can drop or delay a
  session, as they can any connection. They cannot see or change one. Copies of a sign-in ticket
  without the device's key leave nothing behind. A session they break while a person is being
  asked does count as that device giving up, since the person was asked; three of those in 10
  minutes rest the device for 10.

## Not verified yet

- Text typed as characters on a real Mac: `CGEventKeyboardSetUnicodeString` into native apps,
  browsers, terminals, password fields and system prompts. Measured only through the helper's
  build, its gate tests and the headless fixture. An app that reads the key code instead of the
  characters would see key code 0.
- Dead keys and the viewing Mac's own input method in characters mode, and Command+V into the
  Type text box in the desktop app (the fixture runs in a browser).
- The input source read from the helper, which runs with no window, after the Mac switches
  layouts during control. A start read from a helper with no window returned the name and all 16
  keys.
- Capture on an installed, signed release. The capture path was measured with a development
  build; the first real check is turning the switch on at a Mac with a released build.
- The keyboard reading on a real viewing Mac: that `CGEventSourceKeyState` answers truthfully for
  the capture under an Accessibility grant alone, for letters and for each side's modifiers, that
  the capture's tap gets C's key-up after Command's (Command let go first), and a missed key-up
  ending within about 250 to 500 ms. A key posted by software rather than typed (a text expander)
  reads up on the keyboard, so if it is held longer than that it goes up early on the Mac. Measured with the gate tests (a fake keyboard), the viewer's tests and
  the session tests only.
- The banner's Stop on an installed build. It depends on a small file packaged beside the app's
  main code; the app checks the file is there and shows nothing without it, but that the packaged
  one loads is first seen on a released build.
- A Mac with no Touch ID sensor in reach (Mac mini, Mac Studio, a laptop with its lid closed).
  macOS should fall back to the account password there. If it does not, screen sharing cannot be
  turned on at that Mac until a password path is added.
- Touch ID at each open: the dialog on an installed Mac app, and that a cancelled check opens nothing.
  Without a sensor in reach, the password fallback above matters here too: if macOS does not offer
  it, that Mac cannot open another machine's screen.
- Taking a device's access back from another device, on a Mac and on a Linux computer.
- **Ready while away** on a real Linux computer. Its rows were written from the systems' documented
  settings and are checked with tests only.
- A Linux computer reached again after a day locked with the display off, and after a network outage
  longer than 5 minutes.
- A view that ends when the time left in the viewer reaches zero, and a view after **Sign in again
  now** without a new approval.

## For developers

| Part                                      | Where                                                                                                 |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Messages, limits and end reasons          | `packages/contracts/src/screenShare.ts`                                                               |
| The sealed session and the first-use code | `packages/shared/src/screenShareChannel.ts`                                                           |
| Who may open the two sockets              | `apps/server/src/auth/personDevice.ts`, `apps/server/src/screenShare/ScreenShareHttp.ts`              |
| The relay between them                    | `apps/server/src/screenShare/ScreenShareRelay.ts`                                                     |
| The session's rules at the machine        | `apps/desktop/src/screenShare/screenShareSession.logic.ts`                                            |
| The sealed file                           | `apps/desktop/src/screenShare/ScreenShareStore.ts`, `apps/desktop/src/screenShare/screenShareSeal.ts` |
| Capture, prompt and banner                | `apps/desktop/src/screenShare/ScreenCapture.ts`, `apps/desktop/src/screenShare/ScreenShareWindows.ts` |
| Taking access back from another device    | `packages/contracts/src/screenShareTakeBack.ts`, `ScreenShareTakeBacks.ts` beside the relay           |
| The check before a Mac opens a screen     | `apps/desktop/src/screenShare/viewerPersonCheck.ts`                                                   |
| Ready while away                          | `apps/desktop/src/screenShare/screenShareAwayProbes.ts`, `screenShareAwayLinux.ts` beside it          |
| Control rules and the input helper        | `apps/desktop/src/screenShare/screenControl.logic.ts`, `native/screen-control/main.swift`             |
| Linux: capture, input, unlock, approval   | `native/linux-screen-broker/`                                                                         |
| Linux: the service's rules and windows    | `apps/desktop/src/screenShare/linux/`                                                                 |
| Linux: unit, account, PAM, polkit, udev   | `apps/desktop/resources/linux/screen/`                                                                |
| Linux: install, update and removal steps  | `apps/desktop/resources/linux/`: `after-install.tpl`, `before-remove.sh`, `after-remove.tpl`          |
| The viewer and the settings               | `apps/web/src/components/screenShare/`                                                                |

Focused tests:
`node node_modules/vite-plus/bin/vp test run packages/shared/src/screenShareChannel.test.ts packages/shared/src/desktopBootstrapToken.test.ts apps/server/src/auth/personDevice.test.ts apps/server/src/screenShare/ apps/desktop/src/screenShare/`,
and from `apps/web`: `node ../../node_modules/vite-plus/bin/vp test run src/components/screenShare/`.
The Linux package's scripts and contents:
`node node_modules/vite-plus/bin/vp test run scripts/linux-maintainer-scripts.test.ts scripts/build-desktop-artifact.test.ts`;
`scripts/linux-update-proof.mjs` checks install, update and removal on clean Ubuntu machines before a release.
The headless fixture is listed in `docs/operations/checks.md`.

Rules to keep when changing it:

- Nothing turns sharing on or adds a grant without the system's authentication at the machine.
- The server opens, counts and tells the app nothing for a viewer socket until it has shown the
  device's key. A limit keyed on the device that a copied ticket could use up is a way to lock
  that device out.
- Agents get no path to it. A new RPC method, MCP tool or HTTP route for screen sharing is a
  product decision, not a refactor.
- The server stays unable to open a record: it is never given a key.
- No frame leaves before the banner is up.
- On Linux, the package never turns the service on, an update never deletes a grant, and nothing is
  approved by a sudoers file or a polkit rule.
- No input is posted before the banner says "is controlling" and the session list has it. Every end
  of control lets go of every key and button.
