/**
 * The shell script that lists what a box runs, for Settings > About: about-listing.ts sends it through the box's `check` op and parses what
 * it prints. Plain sh for Linux and macOS, with no node, because the Mac's relay runs under launchd without one on PATH. It only reads.
 * Each line it prints is one record, `kind<TAB>field<TAB>...`, and `parseListing` names the fields of each kind. The script sits in a
 * raw template, so it holds no backtick and no dollar-brace form; test/server/about.test.ts runs `sh -n` over it.
 */
const sh = (text: TemplateStringsArray): string => text.raw.join("");

export const LISTING_SCRIPT = sh`H=$HOME; S=$H/.local/share; T=$(printf '\t')
printf 'now\t%s\t%s\n' "$(date +%s)" "$(date +%z)"

# Releases: every <name>/current link under ~/.local/share with its release.json, and every <name>/release.json beside no link.
for c in "$S"/*/current; do
  [ -e "$c" ] || continue
  j=$c/release.json; [ -e "$j" ] || j=$c/RELEASE.json
  printf 'release\t%s\t%s\t' "$(basename "$(dirname "$c")")" "$(readlink "$c")"; [ -e "$j" ] && tr -d '\n\t' < "$j"; echo
done
for r in "$S"/*/release.json; do
  [ -e "$r" ] || continue
  printf 'release\t%s\t\t' "$(basename "$(dirname "$r")")"; tr -d '\n\t' < "$r"; echo
done

# What pi-host loads, and the Prime daemon.
P=$S/pi-host/current
printf 'pi\t'; grep -m1 '"version"' "$P/packages/node_modules/@earendil-works/pi-coding-agent/package.json" | tr -d '\n\t'; echo
printf 'vendored\t'; sed -n 3,4p "$P/packages/pi-host/src/durable/vendor/prime-harness.ts" | tr -d '\n\t'; echo
printf 'prime\t'; "$S/prime-agent/bin/prime-agent" status --json | grep -E '"(version|isDefault)"' | tr -d ' \n\t'; echo

# Tools the parts run on.
for n in "$H/.local/node/bin/node" "$H/.local/bin/node"; do [ -x "$n" ] && { printf 'tool\tnode\t%s\n' "$("$n" --version)"; break; }; done
printf 'tool\tpython\t%s\n' "$(python3 -V 2>&1)"
command -v uv >/dev/null && printf 'tool\tuv\t%s\n' "$(uv --version)"
for t in tailscale /Applications/Tailscale.app/Contents/MacOS/Tailscale; do command -v "$t" >/dev/null && { printf 'tool\ttailscale\t%s\n' "$("$t" version | head -1)"; break; }; done
[ -e "$H/.local/opt/meilisearch/current" ] && printf 'tool\tmeilisearch\t%s\n' "$(readlink "$H/.local/opt/meilisearch/current")"

# systemd: every unit file in the user folder, and the system units sieun-pi's deploy/linux installs.
if command -v systemctl >/dev/null; then
  props=Id,Description,ActiveState,UnitFileState,Result,ActiveEnterTimestamp,InactiveEnterTimestamp,ExecMainStartTimestamp,ExecMainExitTimestamp,LastTriggerUSec
  rows() { awk -v kind="$1" 'BEGIN { RS = ""; FS = "\n" } { printf "%s", kind; for (i = 1; i <= NF; i++) printf "\t%s", $i; print "" }'; }
  ( cd "$H/.config/systemd/user" && systemctl --user show --timestamp=unix -p "$props" $(ls | grep -E '\.(service|timer|socket)$') ) | rows unit
  systemctl show --timestamp=unix -p "$props" cpu-protect.service rcu-boost.service oom-protect.service thp-defrag.service zswap-zstd.service public-inbound-guard.service tailscaled.service docker.service | rows unit
fi

# Docker: the containers of the sieun-pi Stack, of the observability Stack and Komodo's agent, then the Stack's run-and-exit jobs with the
# '<exit code> <epoch>' line a job leaves in ~/.cache/box-jobs/<job>.last.
if command -v docker >/dev/null; then
  found=$TMPDIR; [ -n "$found" ] || found=/tmp; found=$found/about-containers.$$
  ids=$(docker ps -a --format '{{.ID}} {{.Label "com.docker.compose.project"}}' | awk '$2 == "box-sieun-pi" || $2 == "obs" || $2 == "komodo-periphery" { print $1 }')
  [ -n "$ids" ] && docker inspect $ids --format 'container	{{index .Config.Labels "com.docker.compose.project"}}/{{index .Config.Labels "com.docker.compose.service"}}	{{.State.Status}}	{{.State.StartedAt}}	{{.State.FinishedAt}}	{{.State.ExitCode}}	{{.Config.Image}}	{{index .Config.Labels "com.docker.compose.project.config_files"}}' > "$found"
  if [ -s "$found" ]; then
    cat "$found"
    compose=$(awk -F'\t' '$2 ~ /^box-sieun-pi\// { print $8 }' "$found" | sort | head -1)
    [ -r "$compose" ] && awk '/^  [A-Za-z0-9_-]+:[ ]*$/ { name = $1; sub(":", "", name) } /<<: \*job/ { print name }' "$compose" | while read -r job; do
      printf 'job\t%s\t%s\n' "$job" "$(cat "$H/.cache/box-jobs/$job.last" 2>/dev/null)"
    done
  fi
  rm -f "$found"
fi

# launchd: every plist our installers wrote into the user's LaunchAgents (com.sieun, ai.virev and local.devstack labels) with its pid and
# last exit code, whether it runs on a schedule or is kept alive, and since when its process runs; then the Mac app and the Prime daemon,
# which no agent starts.
if command -v launchctl >/dev/null; then
  list=$(launchctl list)
  since() { [ -n "$1" ] && [ "$1" != - ] && ps -o lstart= -p "$1" | tr -s ' '; }
  for f in "$H"/Library/LaunchAgents/*.plist; do
    [ -e "$f" ] || continue; label=$(basename "$f" .plist)
    case $label in com.sieun.*|ai.virev.*|local.devstack*) ;; *) continue ;; esac
    set -- $(printf '%s\n' "$list" | awk -v l="$label" '$3 == l { print $1, $2 }')
    timer=; grep -qE 'StartInterval|StartCalendarInterval' "$f" && timer=timer
    keep=; grep -q KeepAlive "$f" && keep=keep
    printf 'agent\t%s\t%s\t%s\t%s\t%s\t%s\n' "$label" "$1" "$2" "$timer" "$keep" "$(since "$1")"
  done
  app='/Applications/sw factory.app/Contents'
  if [ -d "$app" ]; then
    pid=$(printf '%s\n' "$list" | awk '$3 ~ /^application\.com\.sieun\.chat\./ { print $1 }' | head -1)
    printf 'app\tsw-factory-app\t%s\t%s\n' "$(plutil -extract CFBundleShortVersionString raw "$app/Info.plist")" "$(since "$pid")"
  fi
  printf 'app\tprime-daemon\t\t%s\n' "$(ps -axo lstart=,command= | grep -e '--mode daemon' | grep -v grep | head -1 | cut -c1-24 | tr -s ' ')"
fi

# The repo's folders at origin/main, from the first checkout this box has.
for g in "$H/src/sieun-pi" "$H/Documents/Github/sieun-pi"; do
  [ -d "$g/.git" ] || continue
  git -C "$g" ls-tree -d --name-only origin/main components/ packages/ apps/ legacy/prime/ | awk '{ print "folder\t" $0 }'
  break
done
`;
