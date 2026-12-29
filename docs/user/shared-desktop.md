# Shared Desktop

Open the screen of a computer you left at home, from the computer you have with you. Look at what an
agent is doing there, click through a dialog it cannot pass, or use the desktop as if you were
sitting at it.

![A Mac at home, stuck on a macOS question, opened and answered from a laptop](../images/shared-desktop/answer-from-away.webp)

In the picture, a report on the Mac at home has stopped because macOS wants to know if Terminal may
read the Desktop. One click on **Allow**, from the laptop, and the report finishes.

It is built into Persi, so there is nothing else to install. In the app it is called **Screen
sharing**, and the button is **View screen**.

| You want to                       | What you need                                                                 |
| --------------------------------- | ----------------------------------------------------------------------------- |
| Watch the screen                  | Screen sharing on, and one approval at the computer                           |
| Use its pointer and keyboard      | A second approval, for control                                                |
| Unlock it while nobody is there   | **Can unlock** on for your device, and the installed Persi desktop app        |
| Start all of this from a distance | Not supported the first time. [Set it up before you leave](#before-you-leave) |

## Before you leave

Do this while you are at the computer you want to reach. Every permission is granted there, by a
person, with a password or Touch ID. Persi has no supported way to give the first approval from a
distance.

A sign-in to Persi lasts 7 days. If your account button already shows when it ends, choose
**Sign in again now** before a trip, with the same account. Your saved computers stay. Persi offers
this only in the last 24 hours, so on a longer trip you do it on the way: take what you need to sign
in with you.

### If it is a Mac

You need a few minutes, both computers and the Mac's password.

**1. Turn sharing on.** On that Mac, open **Settings > Machines** and find **Screen sharing**. Turn
on **Let your approved devices view this machine's screen**. macOS asks for Touch ID or your
password.

**2. Let macOS show the screen.** Next to **Show this screen**, press **Open System Settings** and
turn on Persi. Then press **Quit and reopen**, because macOS applies this only after a restart of
the app.

**3. Let macOS accept clicks and keys.** Next to **Control from your devices**, press **Open System
Settings**. The list is called **System & App Protection Override** on macOS 27.3. Other versions
call it **Device Control and Data Access** or **Accessibility**. If Persi is not in the list, press
**+** and choose it.

![The macOS list that allows control, with Persi offered under the plus button](../images/shared-desktop/macos-control-list.webp)

macOS then warns you that an app in this list can control the Mac and reach your data. That is true,
and it is what lets you click and type from far away. If you only want to look, skip this step. To
go on, choose **Override System Protections**, confirm each item and enter your password.

When both rows say **Allowed**, the Mac is ready.

![Screen sharing turned on, with both macOS permissions allowed](../images/shared-desktop/turn-on.webp)

**4. Connect your other computer.** Add the Mac there under **Settings > Machines**. The first time,
the Mac asks whether the new device may use it. Type the 6-character code from the new device and
press **Allow**. [Add a machine](./add-a-machine.md) has the details.

**5. Open the screen once.** On the other computer, press **View screen** next to the Mac. The Mac
shows a question for 60 seconds. Choose **Always allow this device**, then type the 6-digit code
from the Mac on the other computer. If macOS asks whether Persi may bypass its window picker, allow
it.

![The Mac asks whether Work Laptop may view its screen](../images/shared-desktop/allow-view.webp)

**6. Allow control.** On the other computer, press **Request control**. On the Mac, choose **Always
allow control**. **Can unlock this Mac** is already checked. Leave it on if you want to get past the
lock screen while you are away, or clear it if you do not.

![The Mac asks whether Work Laptop may control it](../images/shared-desktop/allow-control.webp)

From now on that device opens the Mac's screen without anyone there.

### If it is a Linux computer

Linux sharing came with Persi 1.3.36. It needs the `.deb` package, systemd and a connected display.
The steps below follow the app. A full test on a released build, with sign-in after a restart, is
still to come, so test your own computer before you rely on it from far away.

1. Install or update the `.deb`, then sign out and in once.
2. On that computer, open **Settings > Machines > Screen sharing** and turn on the switch.
   The system asks for an administrator password.
3. From your other computer, press **View screen**. At the Linux computer, choose **Always allow**.
   The system's dialog shows an ID in four groups. If it matches the ID on your other computer,
   enter the administrator password.
4. Type the 6-digit code from the Linux screen on your other computer, within 60 seconds.
5. Press **Request control** and allow it at the Linux computer. **Can unlock this computer** is
   ticked for you. Clear it if you want control only. Each new permission asks for the administrator
   password again.
6. The login screen is separate. To let the device use it when nobody is signed in, for example
   after a restart, turn on **Can sign in at the login screen** under **Always allowed devices**. It
   needs control and unlock first, and the administrator password. Nothing on the Linux computer's
   screen shows that someone is connected then. This is the part that still waits for a full test.

If you are already away and none of this was done, ask a person at the Linux computer to do it. The
first approval of a device, and every new permission, needs an administrator password there.

### Test it once

Lock the computer. Open its screen from your other computer, unlock it, move the pointer, then
choose **End (locks … again)**. Wait a minute and check that the computer really locked. Five
minutes at home tells you more than any status line.

Then make sure the computer stays reachable: plug it in, stop it from sleeping, and keep Persi
running. **Ready while away** under your device in **Screen sharing** checks these for you, on a Mac
and on a Linux computer. Open it in Persi on that computer, once your device may control it. A row
that says **Unknown** could not be read, so check that one yourself.

## Use it

![Home Mac in the list of machines, with the View screen button](../images/shared-desktop/view-screen.webp)

1. Open **Settings > Machines** and press **View screen** on the computer's card. In the desktop app
   the screen opens in its own window. In a browser it opens over the page. If the button says
   **Screen is off** or **Can't view yet**, pressing it opens the card at the line that says what is
   missing, not the screen.
2. Press **Request control** when you want to click or type.
3. If the computer is locked, type its login password in the **Locked** panel. Persi passes it to
   the system and does not save it.
4. Press **End** when you are done. If you unlocked the computer, choose **End (locks … again)**.
   Persi waits 45 seconds for the same device to come back, then tries to lock the computer. Check
   that it locked: the system can refuse, and Persi then lists the failed lock under **Screen
   sharing** on that computer. **End and leave unlocked** skips this step, and so does **Stop** at a
   Mac.

On a slow connection, turn on **Low bandwidth** in the viewer. **Picture details** shows how the
picture arrives. If the computer has several displays, the viewer has a button for each one.

If a computer's screen is not set up yet, its open card can show **Remind me on …**. It leaves a
reminder in Persi on that computer, at most once in 10 minutes, and turns nothing on. A person
there still has to do it. The card then says whether the reminder is waiting or was seen.

### Use a Mac's shortcuts and Spaces

While you control a Mac, the bar in the viewer has buttons for what your own computer would catch
first. Both computers need a recent version of Persi.

- **Dock**, **Mission Control**, **Apps**, **Spotlight**, **Desktop** and **Next window**.
- The arrows beside **Spaces**, which move to the next desktop. You can also swipe sideways with two
  fingers over the shortcut buttons.
- The icons of the open apps. Click one to bring it to the front.
- **Keys**, a menu that switches apps, forces an app to quit, takes a screenshot, locks the screen
  and more. **Type text…** is there too.

**Type text…** types up to 10,000 characters for you. Press **Type** to send them. Persi does not
read your clipboard. If the two keyboards have different layouts, choose under **Keys go** whether
your keys arrive as keys or as characters.

Press Control+Option+Escape to get your keyboard back. **Stop control** ends control and keeps the
picture. While a device controls a Mac, agents on that Mac pause their own use of the screen.

## Who can see your screen

- **It starts off.** A person at the computer turns it on. A thread, a setting file or another
  machine cannot.
- **You see when it is on.** While someone views an unlocked desktop, a banner names the device and
  has a **Stop** button.
- **Viewing is not control.** They are two permissions, and each one is allowed at the computer.
- **The picture is sealed.** Between two desktop apps it is encrypted from end to end. The services
  in between cannot see it, and Persi does not keep it.
- **Every visit is listed.** The Mac keeps its recent sessions under **Screen sharing**: which
  device, when, and whether it also had control.
- **Permissions run out.** They end 30 days after the last use. Opening the screen renews viewing,
  from a browser too. Only the installed desktop app also renews control and unlock.
- **Sessions end.** One device views at a time, for at most 2 hours. A session can end sooner, often
  within 1 hour. The viewer shows the time left.
- **A Mac asks who you are.** Each time the Mac app opens another computer's screen, it asks for Touch
  ID, Apple Watch or your password first. Windows, Linux and browser tabs do not ask, and neither does
  an older Mac app. The computer you open cannot check this, so lock the device you carry.

![The banner on the Mac names the device and has a Stop button](../images/shared-desktop/banner.webp)

**Remove** takes back everything the device was allowed: viewing, control and unlock. To leave it
with viewing only, remove it, allow viewing again and decline control. **Can unlock** has its own
switch.

![Always allowed devices, with Remove and the Can unlock switch](../images/shared-desktop/allowed-devices.webp)

A device you allow to control your desktop can do what you can do there. Allow only your own.

### If you lose a device

Do both steps for every computer it could open. One alone is not enough.

1. **Take its screen access back.** On another of your devices, open **Settings > Machines** and the
   computer's card. Open **Devices that may open this screen** and press **Take back**. At the computer
   itself, press **Remove** under **Screen sharing**.
2. **Remove it from the approved devices.** On that computer, open **Settings > Machines > Devices that
   can use this machine**, open **Allowed** and press **Remove**. This ends its sessions. If you are
   away, do it through **View screen** from a device you still have.

**Refused from now on** means the device is locked out already, and its permissions are deleted when
Persi there is open or updated. If the computer cannot be reached at all, nothing is taken back yet:
try again when it is online. To let a device back in, a person at the computer must allow it again.

[Taking access back](../studio/screen-sharing.md#take-a-devices-access-back) has the details.

## What it cannot do

- Give the first permission from a distance.
- Show a Windows computer. You can view from Windows, not the other way round.
- Get past a disk password at startup, such as FileVault, or wake a Mac that is asleep.
- Unlock a computer from a phone or a browser tab. Use the installed desktop app.
- Send sound, files or the clipboard.

## If it does not work

| You see                                   | Do this                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------ |
| The card says something is missing        | Follow the steps under it. Each one names the computer it is done on                 |
| Nobody answered the request               | A request ends after 60 seconds. Ask again when somebody is at the computer          |
| **Request control** is greyed out         | On that Mac, turn on Persi in the list the viewer names                              |
| The switch is on, but control still fails | On that Mac, turn Persi off and on again in the list, or use **Reset and ask again** |
| Unlock paused                             | Three wrong passwords pause it for 15 minutes                                        |

Every rule, limit and protection is in the [Screen sharing reference](../studio/screen-sharing.md).
