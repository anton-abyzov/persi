#!/usr/bin/env bash
# Gets a CI emulator ready for the screen tests. A slow start can leave a system dialog, such as
# "Pixel Launcher isn't responding", holding the focus; every test that presses Back or reads the
# screen then fails. A screen opened here must get the focus and the home screen must get it back.
# If not, the phone restarts once. All of it ends within about 15 minutes, hung phone or not.
set -uo pipefail

screen_seconds=${READY_SCREEN_SECONDS:-180}
pause=${READY_PAUSE:-2}
end=$((SECONDS + ${READY_TOTAL_SECONDS:-840}))

# No single command may hang the job.
phone() { timeout 20 adb "$@"; }

# The moment to give up: $1 seconds from now, or the end of the whole check.
until_seconds() { local at=$((SECONDS + $1)); echo $((at < end ? at : end)); }

booted() { phone shell '[ "$(getprop sys.boot_completed)" = 1 ] && pm path android' >/dev/null 2>&1; }

wait_for_boot() {
  local until
  until=$(until_seconds 240)
  while [ "$SECONDS" -lt "$until" ]; do
    booted && return
    sleep "$pause"
  done
  return 1
}

boot_id() { phone shell cat /proc/sys/kernel/random/boot_id 2>/dev/null | tr -d '\r'; }

# adb still answers for a moment after "adb reboot", so wait for a new boot before anything else.
restart() {
  local before now until
  before=$(boot_id)
  [ -n "$before" ] || return 1
  phone reboot
  until=$(until_seconds 240)
  while [ "$SECONDS" -lt "$until" ]; do
    sleep "$pause"
    now=$(boot_id)
    [ -n "$now" ] && [ "$now" != "$before" ] && { wait_for_boot; return; }
  done
  return 1
}

# Hung system apps are closed instead of showing a dialog over the tests, and nothing animates.
prepare() {
  local setting
  for setting in hide_error_dialogs=1 window_animation_scale=0 transition_animation_scale=0 animator_duration_scale=0; do
    phone shell settings put global "${setting%=*}" "${setting#*=}" || return 1
  done
}

unlock() {
  phone shell input keyevent KEYCODE_WAKEUP
  phone shell wm dismiss-keyguard
}

focus() { phone shell dumpsys window displays 2>/dev/null | tr -d '\r' | grep -m1 mCurrentFocus | sed 's/^ *//'; }

hangs() { phone logcat -d -b events 2>/dev/null | grep -a am_anr | tail -5 | cut -c1-300; }

# Waits for three reads in a row, so a screen that is only passing through does not count.
# $1 is the focus to wait for. The command after it runs again only every tenth read: a slow phone
# asked for the same screen again and again may never finish opening it.
focus_settles_on() {
  local want=$1 held=0 now last=none reads=0 until
  shift
  until=$(until_seconds "$screen_seconds")
  while [ "$SECONDS" -lt "$until" ]; do
    if [ "$held" -eq 0 ] && [ $((reads % 10)) -eq 0 ]; then
      unlock >/dev/null 2>&1
      phone "$@" >/dev/null 2>&1
    fi
    reads=$((reads + 1))
    sleep "$pause"
    now=$(focus)
    [ "$now" = "$last" ] || echo "$(date +%T) $now"
    last=$now
    if grep -Eq "$want" <<<"$now"; then held=$((held + 1)); else held=0; fi
    [ "$held" -lt 3 ] || return 0
  done
  return 1
}

# A new screen gets the focus, and the home screen gets it back. Both must be real screens
# ("package/activity"): the dialog of a hung launcher names the launcher too.
phone_is_ready() {
  prepare || { echo "The phone did not take its settings."; return 1; }
  focus_settles_on ' com\.android\.settings/' shell am start -a android.settings.SETTINGS || return 1
  phone shell am force-stop com.android.settings
  focus_settles_on ' [^ ]+/[^ ]*[Ll]auncher' shell input keyevent KEYCODE_HOME
}

report() {
  echo "Focused window: $(focus)"
  echo "Apps that stopped responding: $(hangs)"
}

wait_for_boot || { echo "::error::The test phone did not finish starting, so no test ran."; exit 1; }

if ! phone_is_ready; then
  echo "::warning::The focus does not reach a new screen and the home screen on the test phone. Restarting it once."
  report
  restart || { echo "::error::The test phone did not finish restarting, so no test ran."; exit 1; }
  if ! phone_is_ready; then
    echo "::error::The focus still does not reach a new screen and the home screen, so no test ran."
    report
    exit 1
  fi
fi
report
