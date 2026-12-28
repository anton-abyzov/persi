#!/usr/bin/env bash
# Gets a CI emulator ready for the screen tests. A slow start can leave a system dialog, such as
# "Pixel Launcher isn't responding", holding the focus; every test that presses Back or reads the
# screen then fails. A screen opened here must get the focus and the home screen must get it back.
# If not, the phone restarts once.
set -uo pipefail

tries=${READY_TRIES:-90}
pause=${READY_PAUSE:-2}

wait_for_packages() {
  timeout 300 adb wait-for-device shell 'for i in $(seq 1 90); do [ "$(getprop sys.boot_completed)" = 1 ] && pm path android >/dev/null 2>&1 && exit 0; sleep 2; done; exit 1'
}

# Hung system apps are closed instead of showing a dialog over the tests, and nothing animates.
prepare() {
  local scale
  adb shell settings put global hide_error_dialogs 1
  for scale in window_animation_scale transition_animation_scale animator_duration_scale; do
    adb shell settings put global "$scale" 0
  done
  adb shell input keyevent KEYCODE_WAKEUP
  adb shell wm dismiss-keyguard
}

boot_id() { timeout 10 adb shell cat /proc/sys/kernel/random/boot_id 2>/dev/null | tr -d '\r'; }

# adb still answers for a moment after "adb reboot", so wait for a new boot before anything else.
restart() {
  local before now
  before=$(boot_id)
  [ -n "$before" ] || return 1
  timeout 30 adb reboot
  for _ in $(seq 90); do
    sleep "$pause"
    now=$(boot_id)
    [ -n "$now" ] && [ "$now" != "$before" ] && { wait_for_packages; return; }
  done
  return 1
}

focus() { adb shell dumpsys window displays 2>/dev/null | tr -d '\r' | grep -m1 mCurrentFocus | sed 's/^ *//'; }

hangs() { adb logcat -d -b events 2>/dev/null | grep -a am_anr | tail -5 | cut -c1-300; }

# Waits for three reads in a row, so a screen that is only passing through does not count.
# $1 is the focus to wait for. The command after it runs again only every tenth read: a slow phone
# asked for the same screen again and again may never finish opening it.
focus_settles_on() {
  local want=$1 held=0 now last=none try
  shift
  for try in $(seq 0 $((tries - 1))); do
    [ "$held" -gt 0 ] || [ $((try % 10)) -ne 0 ] || "$@" >/dev/null 2>&1
    sleep "$pause"
    now=$(focus)
    [ "$now" = "$last" ] || echo "$(date +%T) $now"
    last=$now
    if grep -Eq "$want" <<<"$now"; then held=$((held + 1)); else held=0; fi
    [ "$held" -lt 3 ] || return 0
  done
  return 1
}

# A new screen gets the focus, and the home screen gets it back.
phone_is_ready() {
  focus_settles_on 'com\.android\.settings/' adb shell am start -a android.settings.SETTINGS || return 1
  adb shell am force-stop com.android.settings
  focus_settles_on '[Ll]auncher' adb shell input keyevent KEYCODE_HOME
}

report() {
  echo "Focused window: $(focus)"
  echo "Apps that stopped responding: $(hangs)"
}

wait_for_packages || { echo "The phone did not finish starting."; exit 1; }
prepare

if ! phone_is_ready; then
  echo "::warning::The focus does not reach a new screen and the home screen on the test phone. Restarting it once."
  report
  restart || { echo "::error::The test phone did not finish restarting, so no test ran."; exit 1; }
  prepare
  if ! phone_is_ready; then
    echo "::error::The focus still does not reach a new screen and the home screen, so no test ran."
    report
    exit 1
  fi
fi
report
