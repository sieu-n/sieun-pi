#!/bin/sh
# The host side of one slow route sweep. A sweep walks every screen the owner uses on live :5184 at his 200 ms round trip (HTTP/2, TLS,
# netem, MTU 1280) and scores each route's wait as the d2 duty does. It makes two passes: "fresh" on a new browser profile, then "kept" on
# the same profile after a reload, as his browser comes back with its IndexedDB answers. It writes <data>/runs/<label>/ and summary.md there.
#
# Komodo runs this file as the service p155-sweep of auto-sns-agent apps/infra/box/compose.sieun-pi.yml, through the Action job, with the
# label and groups as the command. Start a sweep with run.sh beside this file, never by hand: the owner's rule is that nothing on the box
# runs outside Komodo (#dev-search-general p61, mwr04wy5), and devops guy's check komodo-managed.mjs flags a container of no Komodo project.
#
# This side needs the host's network and process list: the bridge from a unix socket to 127.0.0.1:5184, the sampler and the score. The
# browser side needs netem on its own loopback, so it is a second container, the service p155-sweep-rig of the same file (rig.sh), which
# this file starts under its own compose project and removes at its exit. Bridge, socket, proxy port and container belong to one run, so
# two sweeps with two labels share only fixture.json and allow.json, which setup.mjs writes the same each time.
# Usage: job.sh [--reps <n>] [<label> [group ...]]      (no group walks every file in groups/; no label names the run komodo-<UTC time>)
set -e
S=$(dirname "$(readlink -f "$0")")
W=${SWEEP_DATA:-/home/sieun/work/p155-sweep}
: "${SWEEP_COMPOSE:?the compose file that holds the service p155-sweep-rig}" "${SWEEP_PROJECT:?the compose project of this run}"
REPS=10
if [ "$1" = "--reps" ]; then REPS=$2; shift 2; fi
L=${1:-komodo-$(date -u +%m%d-%H%M)}
[ $# -gt 0 ] && shift
case $L in *[!A-Za-z0-9_.-]*|[!A-Za-z0-9]*) echo "label $L: use letters, digits, _ . and - only, since it names the run folder and the rig container"; exit 2 ;; esac
O=$W/runs/$L
C=p155-sweep-rig-$L
SOCK=$O/chat.sock
# Linux takes a unix socket path of 107 bytes at most (sun_path in unix(7)).
if [ ${#SOCK} -gt 107 ]; then echo "label $L: $SOCK is over the 107 bytes of a unix socket path"; exit 2; fi
mkdir -p "$O" "$W/rig"
exec 9> "$O/.lock"
flock -n 9 || { echo "a sweep with the label $L runs already"; exit 1; }
[ -f "$W/rig/key.pem" ] || openssl req -x509 -newkey rsa:2048 -nodes -keyout "$W/rig/key.pem" -out "$W/rig/cert.pem" -days 30 -subj /CN=127.0.0.1 2>/dev/null

BRIDGE=
SAMPLER=
cleanup() {
  set +e
  [ -n "$SAMPLER" ] && kill "$SAMPLER" 2>/dev/null
  [ -n "$BRIDGE" ] && kill "$BRIDGE" 2>/dev/null
  docker rm -f "$C" >/dev/null 2>&1
  rm -f "$SOCK"
}
trap cleanup EXIT
trap 'exit 143' TERM INT HUP

rm -f "$O"/load.jsonl "$O"/pressure.jsonl "$O"/bridge-lag.jsonl "$O"/proxy-requests.jsonl "$O"/proxy-lag.jsonl "$O"/*-chrome.jsonl "$O"/*-lag.jsonl "$O"/*-walk.json "$O"/*-timings.jsonl
rm -rf "$O/profile"
node "$S/unixbridge.mjs" "$SOCK" 5184 "$O/bridge-lag.jsonl" > "$O/bridge.log" 2>&1 &
BRIDGE=$!
node "$S/setup.mjs" "$W" > "$O/fixture.txt"
cp "$W/fixture.json" "$O/fixture.json"
readlink /home/sieun/.local/share/sieun-pi-apps-chat/current > "$O/release.txt"
# Box load every 10 s, the chat server's pid (a change is a restart inside the run) and the CPU stall of the rig and of the chat server.
node "$S/sampler.mjs" "$O" "$C" > "$O/sampler.log" 2>&1 &
SAMPLER=$!
date +%s%3N > "$O/started.txt"
[ -S "$SOCK" ] || { echo "the bridge made no socket: $(cat "$O/bridge.log")"; exit 1; }
# The rig's own output is in rig.log, and each pass's in fresh.log and kept.log. A pass that ends early still leaves lines to score.
docker compose --progress quiet -p "$SWEEP_PROJECT" -f "$SWEEP_COMPOSE" run --rm -T --name "$C" -e SWEEP_REPS="$REPS" p155-sweep-rig "$O" "$@" > "$O/rig.log" 2>&1 || true
[ -s "$O/fresh-walk.json" ] || { echo "the rig wrote no fresh walk:"; tail -20 "$O/rig.log" "$O/fresh.log" 2>/dev/null; exit 1; }
node "$S/cleanup.mjs" > "$O/cleanup.txt" 2>&1 || true
touch "$O/sampler.stop"
sleep 2
node "$S/score.mjs" "$O/summary" "fresh=$O/fresh-timings.jsonl,$O/fresh-walk.json" "kept=$O/kept-timings.jsonl,$O/kept-walk.json" > /dev/null
echo "" >> "$O/summary.md"
echo "Started on $(cat "$O/release.txt"), ended on $(readlink /home/sieun/.local/share/sieun-pi-apps-chat/current), load at the end $(cut -d' ' -f1-3 /proc/loadavg)." >> "$O/summary.md"
echo "$O/summary.md"
head -1 "$O/summary.md"
