#!/bin/sh
# Starts one slow route sweep of apps/chat on live :5184 through Komodo and waits for it: the Action job runs the service p155-sweep of
# the Stack box-sieun-pi (job.sh) as the compose project m02-p155-sweep, with the label and groups as its command. It prints the job's
# output, which ends with the path and the first line of runs/<label>/summary.md, and exits non-zero when the job failed.
# Usage: sh run.sh <label> [group ...]      (no group walks every file in groups/; SWEEP_REPS=<n> in the environment for fewer reps)
# After a red d2 run: sh ~/work/p155-sweep/run.sh d2-$(date +%m%d-%H%M)
set -e
[ $# -gt 0 ] || { echo "usage: sh run.sh <label> [group ...]"; exit 2; }
cd /home/sieun/Documents/Github/auto-sns-agent
exec dotenvx run -q -f apps/infra/.env -- node apps/infra/komodo/komodo.mjs job box-sieun-pi m02-p155-sweep p155-sweep ${SWEEP_REPS:+--reps "$SWEEP_REPS"} "$@"
