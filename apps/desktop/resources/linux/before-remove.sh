#!/bin/sh
# Runs as root before dpkg removes this package's files or replaces them with another version's.
# Ends a Shared Desktop session while the version that started it is still installed. Stopping the
# service lets go of all input and locks a machine that was unlocked from another device.
# It never fails: an update or a removal must not hang on a service that is already broken.

UNIT=persi-screen-host.service
BROKER=/usr/lib/specwithcode/persi-screen-broker

if [ "${1:-}" = remove ] && command -v systemctl > /dev/null 2>&1; then
    # Works without a running systemd as well, as in a container or an image build. An update leaves
    # the owner's choice alone.
    systemctl disable --quiet "$UNIT" || true
fi

case "${1:-}" in
    remove | upgrade | deconfigure | failed-upgrade)
        if [ -d /run/systemd/system ] && command -v systemctl > /dev/null 2>&1; then
            systemctl stop "$UNIT" || true
        fi
        # Still there: the service died earlier, or its own stop step could not lock.
        if [ -e /run/persi-screen/armed ] && [ -x "$BROKER" ]; then
            "$BROKER" relock-if-armed || true
        fi
        ;;
esac

exit 0
