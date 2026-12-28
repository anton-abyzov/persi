#!/usr/bin/env bash
# Gets a CI emulator ready for the screen tests. A slow start can leave a system window, such as
# "System UI isn't responding", holding the focus; every test that presses Back or reads the
# screen then fails. A screen opened here must get the focus. If it does not, the phone restarts once.
set -uo pipefail

tries=${READY_TRIES:-30}
pause=${READY_PAUSE:-2}

wait_for_packages() {
  adb wait-for-device shell 'for i in $(seq 1 90); do [ "$(getprop sys.boot_completed)" = 1 ] && pm path android >/dev/null 2>&1 && exit 0; sleep 2; done; exit 1'
}

focus() { adb shell dumpsys window displays 2>/dev/null | tr -d '\r' | grep -m1 mCurrentFocus | sed 's/^ *//'; }

hangs() { adb logcat -d -b events 2>/dev/null | grep -a am_anr | tail -5 | cut -c1-300; }

# Two reads in a row, so a screen that is only passing through does not count.
screen_gets_focus() {
  local held=0
  for _ in $(seq "$tries"); do
    adb shell am start -a android.settings.SETTINGS >/dev/null 2>&1
    sleep "$pause"
    case "$(focus)" in
      *com.android.settings*) held=$((held + 1)); [ "$held" -ge 2 ] && return 0 ;;
      *) held=0 ;;
    esac
  done
  return 1
}

report() {
  echo "Focused window: $(focus)"
  echo "Apps that stopped responding: $(hangs)"
}

wait_for_packages || { echo "The phone did not finish starting."; exit 1; }
# Close a hung app instead of showing a dialog over the tests. The setting survives the restart.
adb shell settings put global hide_error_dialogs 1

if ! screen_gets_focus; then
  echo "::warning::A new screen does not get the focus on the test phone. Restarting it once."
  report
  adb reboot
  sleep "$pause"
  wait_for_packages || { echo "The phone did not finish restarting."; exit 1; }
  if ! screen_gets_focus; then
    echo "::error::A new screen still does not get the focus on the test phone, so no test ran."
    report
    exit 1
  fi
fi
report
adb shell am force-stop com.android.settings
adb shell input keyevent KEYCODE_HOME
