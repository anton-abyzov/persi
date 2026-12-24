#!/bin/bash

# Delete the link to the binary
# update-alternatives --remove <name> <path>: 'path' must be the registered alternative binary,
# not the generic symlink — see https://man7.org/linux/man-pages/man1/update-alternatives.1.html
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/opt/${sanitizedProductName}/${executable}'
else
    rm -f '/usr/bin/${executable}'
fi

APPARMOR_PROFILE_DEST='/etc/apparmor.d/${executable}'

# Remove and unload apparmor profile.
if [ -f "$APPARMOR_PROFILE_DEST" ]; then
  # Unload the profile from the running kernel before deleting the file so the
  # policy is not left enforced until the next reboot.  Mirror the chroot guard
  # used in the after-install script — live AppArmor operations are not
  # meaningful inside a chroot.
  # https://wiki.debian.org/AppArmor/HowToUse
  if apparmor_status --enabled > /dev/null 2>&1; then
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --remove "$APPARMOR_PROFILE_DEST" || true
    fi
  fi
  rm -f "$APPARMOR_PROFILE_DEST"
fi

# --- Persi's own steps. Everything above is electron-builder's after-remove template unchanged: a
# custom script replaces it. scripts/linux-maintainer-scripts.test.ts compares the two.
template_status=$?

# dpkg also runs this script with "upgrade" in the middle of an update. Only a removal deletes who may
# see this machine, its keys and its attempt limits.
case "${1:-}" in
    remove | purge)
        rm -rf /etc/persi/screen-host.* /var/lib/persi-screen /run/persi-screen/armed
        rmdir /etc/persi /run/persi-screen 2> /dev/null || true
        # Normally gone already (before-remove.sh). Left behind, it would turn a later install on.
        rm -f /etc/systemd/system/*.wants/persi-screen-host.service
        if [ -d /run/systemd/system ] && command -v systemctl > /dev/null 2>&1; then
            systemctl daemon-reload || true
            systemctl reset-failed persi-screen-host.service 2> /dev/null || true
        fi
        if [ -d /run/udev ] && command -v udevadm > /dev/null 2>&1; then
            udevadm control --reload || true
        fi
        ;;
esac

exit "$template_status"
