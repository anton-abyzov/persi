#!/usr/bin/env bash
# Gets a CI emulator ready for the screen tests. A slow start can leave a system window, such as
# "System UI isn't responding", holding the focus; every test that presses Back or reads the
# screen then fails. A screen opened here must get the focus and the home screen must get it back.
# If not, the phone restarts once.
set -uo pipefail

tries=${READY_TRIES:-30}
pause=${READY_PAUSE:-2}

wait_for_packages() {
  adb wait-for-device shell 'for i in $(seq 1 90); do [ "$(getprop sys.boot_completed)" = 1 ] && pm path android >/dev/null 2>&1 && exit 0; sleep 2; done; exit 1'
}

focus() { adb shell dumpsys window displays 2>/dev/null | tr -d '\r' | grep -m1 mCurrentFocus | sed 's/^ *//'; }

hangs() { adb logcat -d -b events 2>/dev/null | grep -a am_anr | tail -5 | cut -c1-300; }

# Waits for three reads in a row, so a screen that is only passing through does not count.
# $1 is the focus to wait for; the command after it runs again until that focus shows.
focus_settles_on() {
  local want=$1 held=0
  shift
  for _ in $(seq "$tries"); do
    [ "$held" -gt 0 ] || "$@" >/dev/null 2>&1
    sleep "$pause"
    if focus | grep -Eq "$want"; then held=$((held + 1)); else held=0; fi
    [ "$held" -lt 3 ] || return 0
  done
  return 1
}

# A new screen gets the focus, and the home screen gets it back.
phone_is_ready() {
  focus_settles_on 'com\.android\.settings/' adb shell am start -a android.settings.SETTINGS || return 1
  report
  adb shell am force-stop com.android.settings
  focus_settles_on '[Ll]auncher' adb shell input keyevent KEYCODE_HOME
}

report() {
  echo "Focused window: $(focus)"
  echo "Apps that stopped responding: $(hangs)"
}

wait_for_packages || { echo "The phone did not finish starting."; exit 1; }
# Close a hung app instead of showing a dialog over the tests. The setting survives the restart.
adb shell settings put global hide_error_dialogs 1

if ! phone_is_ready; then
  echo "::warning::The focus does not reach a new screen and the home screen on the test phone. Restarting it once."
  report
  adb reboot
  sleep "$pause"
  wait_for_packages || { echo "The phone did not finish restarting."; exit 1; }
  if ! phone_is_ready; then
    echo "::error::The focus still does not reach a new screen and the home screen, so no test ran."
    report
    exit 1
  fi
fi
report
