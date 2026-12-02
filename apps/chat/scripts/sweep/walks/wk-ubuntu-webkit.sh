#!/bin/sh
# Installs Ubuntu's WebKitGTK as root in the rig container of one sweep run, so a wk-opens arm with "engine": "ubuntu" can start it.
# The walk runs as a plain user in that container and waits up to 10 minutes for the browser to appear. Start this on the host about
# 25 s after the run, once the container's own start has let go of apt's lock; it waits for the container and for the lock.
# Usage: sh wk-ubuntu-webkit.sh <label>          (the container is p155-sweep-rig-<label>, which the run removes at its end)
[ $# -eq 1 ] || { echo "usage: sh wk-ubuntu-webkit.sh <label>"; exit 2; }
C=p155-sweep-rig-$1
for i in $(seq 1 120); do docker ps --format '{{.Names}}' | grep -qx "$C" && break; sleep 2; done
docker ps --format '{{.Names}}' | grep -qx "$C" || { echo "no container $C after 4 minutes"; exit 2; }
date -u +%FT%TZ
docker exec -u 0 -e DEBIAN_FRONTEND=noninteractive "$C" sh -c 'apt-get -o DPkg::Lock::Timeout=180 update -q 2>&1 | tail -2; apt-get -o DPkg::Lock::Timeout=180 install -y -q --no-install-recommends libwebkitgtk-6.0-4 2>&1 | tail -6; dpkg-query -W libwebkitgtk-6.0-4 libjavascriptcoregtk-6.0-1'
echo "exit=$?"; date -u +%FT%TZ
