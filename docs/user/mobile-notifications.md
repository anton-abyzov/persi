# Mobile notifications

Your phone can alert you when an agent finishes, fails, needs approval, or asks for input, so you do not have to watch the app. These steps apply to the Persi phone app; see [Install](./install.md#phone-app) for how to get it.

1. On the computer, sign in to Persi and turn on **Activity for phone notifications** in **Settings → Machines**.
2. On the phone, sign in to the same account and allow notifications when it asks. It asks once; Android 12 and older do not ask.

Tap a notification to open its thread.

On Android, one card in the notification shade follows your working threads, so you can track them without opening the app. Finished results remain visible for up to 15 minutes. You can dismiss a card without disabling alerts. To stop future cards, turn off **Ongoing agent activity** in the app's **Settings**, under **Notifications**; it is on by default. The iPhone app sends alerts only.

On iPhone, alerts stay quiet while the app is open. On Android, only the alert for the thread you are viewing stays quiet. Viewing a thread on another device does not silence your phone's alerts.

Android notifications require Android 8.0 or newer and Google Play services. Android 16 and newer can promote ongoing activity to a Live Update, subject to system settings and device support. Other devices show a regular ongoing notification.

Notification permission and Android notification channels are controlled in system Settings. Background delivery requires Persi; a direct or Tailscale connection alone does not enable push notifications. The mobile app does not need to maintain a connection to your environment. Force-stopping the Android app in system Settings prevents push delivery until you open it again.
