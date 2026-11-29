#!/bin/sh
# The browser side of one slow route sweep, the entry of the service p155-sweep-rig (auto-sns-agent apps/infra/box/compose.sieun-pi.yml),
# which job.sh starts once a sweep. The container has a network namespace of its own, so the netem below is on this container's loopback
# only: 100 ms each way and MTU 1280, the owner's 200 ms round trip from Korea over tailscale. The proxy (HTTP/2 over TLS, as tailscale
# serve gives him) listens on that loopback and reaches the chat server through the bridge socket job.sh made in the run folder.
# Usage: rig.sh <run folder> [group ...]      (SWEEP_REPS in the environment)
set -e
S=$(dirname "$(readlink -f "$0")")
if [ "$(id -u)" = 0 ]; then
  # Playwright's image has no tc. The rig before 11-29 fetched it the same way at each start, with apk in an alpine helper.
  command -v tc >/dev/null || { apt-get update -qq && apt-get install -y -qq --no-install-recommends iproute2 >/dev/null; }
  ip link set lo mtu 1280
  tc qdisc add dev lo root netem delay 100ms limit 100000
  exec setpriv --reuid 1001 --regid 1001 --clear-groups sh "$0" "$@"
fi
O=$1; shift
W=$(dirname "$(dirname "$O")")
# The namespace is this run's own, so the port is free. It is none of the ports Chrome refuses (net::ERR_UNSAFE_PORT ended a sweep on 6668).
PORT=8443
node "$S/proxy.mjs" "$PORT" "$O/chat.sock" "$W/rig/key.pem" "$W/rig/cert.pem" "$O/timings.jsonl" "$W/allow.json" > "$O/proxy.log" 2>&1 &
PROXY=$!
for TRY in 1 2 3 4 5 6 7 8 9 10; do grep -q "^h2 $PORT" "$O/proxy.log" && break; sleep 1; done
grep -q "^h2 $PORT" "$O/proxy.log" || { echo "the proxy did not start: $(cat "$O/proxy.log")"; exit 1; }
for PASS in fresh kept; do
  # The proxy makes the timings file only at its first batch, so it exists before the pass.
  : > "$O/timings.jsonl"
  NODE_TLS_REJECT_UNAUTHORIZED=0 node "$S/sweep.mjs" "https://127.0.0.1:$PORT" "$O/profile" "$O/$PASS-walk.json" "$O/fixture.json" "$@" > "$O/$PASS.log" 2>&1 || true
  mv "$O/timings.jsonl" "$O/$PASS-timings.jsonl"
done
kill "$PROXY"
wait "$PROXY" || true
