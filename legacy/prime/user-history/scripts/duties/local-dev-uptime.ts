import { realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";
import type { Light } from "../../../../../apps/chat/web/src/lib/api/shared/duty.ts";
import { pathToFileURL } from "node:url";
import { type FlaggedSlice, HOST_AWAY, type PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { loadHosts, roleUrl } from "../../src/hosts.ts";
import { treeMb, treePids } from "./demo-sandbox.ts";
import type { MemoryGroupId } from "../../src/shared/types.ts";
import { isLinuxReading, readWatch, type UsableMiss, unusable, type WatchLine } from "../../src/mac-usable-watch.ts";
import { chatDataDir } from "../../src/owner-ok.ts";
import { groupOf } from "../../../../../components/prime-relay/host-stats.ts";
import { hostViews, RIG_GROUPS, swapFellAt } from "./whole-system.ts";
import { macSilent } from "./mac-reach.ts";

/**
 * The helper of the duty "Local dev servers" (`node --import tsx scripts/duties/local-dev-uptime.ts`): how many of the 5 dev services gave no
 * 200 within 5 s, the wiki's real memory against its cap, and restarts of the wiki and search since the last run. Each service's answer and time
 * goes into the flagged items as run detail. No model call. The wiki is the one server at the wiki host of hosts.json. On us-metal02 it runs as
 * the container box-sieun-pi-wiki-1 of the Komodo Stack box-sieun-pi since 11-21 (sieun-pi-wiki.service under systemd before, llm-wiki.service
 * until 2026-11-03) and elsewhere as the llm-wiki app of the pm2 dev stack, so its memory and restarts come from whichever of the two holds it.
 * Convex and the crawler API may run on another box behind local port forwards. Convex's URL is the one the search dev app uses
 * (apps/search/.env.local), and the crawler's is the one the local Vent uses (.cache/dev/vent.env), because search reaches the crawler through
 * Vent and its tiers dropped CRAWLER_API_URL on 11-04 (auto-sns-agent b4497e1a57). When that file points a service away from this machine
 * (`pnpm dev:crawler staging`), the local one is off by design and does not count as down.
 * It also reads the owner's Mac: mac_servers_not_answering counts which of its search app, design demo, Vent, crawler API and Convex forward gave no 200 over ssh,
 * less a crawler API whose store box container was stopped on purpose (exited 0), which the run detail names as crawler_stopped instead,
 * mac_convex_push_stale is 1 when its Convex watcher's newest push failed and no push succeeded after the newest convex/ change, mac_unusable_min
 * counts the minutes of the last 24 h that the Mac usable watch read unusable (src/mac-usable-watch.ts USABLE, the same line d7 judges a minute
 * by), and mac_unreachable is 1 when ssh cannot reach it (asleep), which fails no check.
 * store_box_swap_used_mb reads the M2 Air store box that hosts local Convex and the dev stores over ssh, with its memory pressure level and
 * its three biggest processes as run detail, and store_box_vm_io_full_pct reads the IO stall of the Docker VM that runs local Convex there.
 * Local Convex schema evals start to pass their 1 s limit over 6,000 MB of swap there (measured 10-13 to 10-27), which is that light's target.
 * dev_node_off_pin counts the search and API portal dev servers here and on the Mac that run a Node other than their checkout's `.node-version`
 * (measureDevNode).
 * The output's `lights` (`uptimeLights`) are the five numbers the card shows. A number the run could not read is amber "not measured":
 * its unusable minutes when the watch holds no Mac minute, the store box's swap when ssh fails. The Mac's servers are the one exception
 * (`macServersLight`): a run that finds the Mac away shows amber "Mac away since <time>", and any other run that cannot read them shows how
 * many days ago they were last read, kept in STATE_FILE, red from MAC_UNREAD_DAYS.
 * local-dev-uptime.duty.json holds the duty's name, text and helper line.
 */

const REPO = process.env.LLM_WIKI_REPO || join(homedir(), "Documents/Github/auto-sns-agent");
/** The owner's 200 check: an answer slower than 5 s counts as no answer. */
export const ANSWER_TIMEOUT_MS = 5000;
/** The wiki's memory cap, the one dev-guard kills it over. */
export const CAP_MB = 4096;
export const WIKI_CONTAINER = "box-sieun-pi-wiki-1";
/** The search dev server on us-metal02, a container of the Komodo Stack box-dev since the pm2 dev stack there stopped on 11-08. */
export const SEARCH_CONTAINER = "box-dev-search-1";

/** A service: its metric key prefix, and either a fixed URL or the search app's env key for its base URL plus the health path. */
export type Service = { key: string; url: string } | { key: string; envKey: string; envFile: string; path: string };
export const SERVICES: readonly Service[] = [
  { key: "search", url: "http://localhost:5174/" },
  { key: "api-portal", url: "http://localhost:5175/" },
  { key: "convex", envKey: "PUBLIC_CONVEX_URL", envFile: "apps/search/.env.local", path: "/version" },
  { key: "crawler", envKey: "CRAWLER_API_URL", envFile: ".cache/dev/vent.env", path: "/health" },
];
/** The owner's Mac (the `mac` alias of ~/.ssh/config.d/mac.conf), its dev servers, and the targets that keep it usable (owner, 10-09: "have it your duty to have usable mac"). */
export const MAC_HOST = "mac";
/**
 * Vent :8791 carries every Clerk call of the search app; it answers 401 on / and 200 only on /healthz. :8787 is the Mac's forward to the
 * local crawler on the M2 Air store box, which restarted from 10-26 04:40Z to 10-27 17:51Z on a squashed Alembic revision while no d1 metric
 * read it. :3210 is the Mac's socat forward to local Convex on the store box. The socat accepts every connect, so only an HTTP answer from
 * /version shows Convex is up: on 11-03 from about 15:32Z its requests took up to 385 s while the store box's Docker VM read 37-63% full
 * IO pressure, and 5174 pages that read Convex never painted.
 * A :8787 with no answer while the store box's crawler-v3 container reads exited with code 0 is a crawler someone stopped on purpose and does
 * not count (crawlerHeld): on 11-20 at 10:48:51Z a job ran `docker compose stop crawler-v3` there under owner rule c230 ("NEVER EVER FUCKING
 * RUN WITHOUT PROXY JUST STOP FOR NOW"), and every d1 run after it read :8787 as a down server.
 */
export const MAC_PORTS = [{ port: 5174, name: "search app", path: "/" }, { port: 5180, name: "design demo", path: "/" },
  { port: 8791, name: "Vent", path: "/healthz" }, { port: 8787, name: "crawler API", path: "/health" },
  { port: 3210, name: "Convex", path: "/version" }] as const;
/**
 * The window mac_unusable_min covers, one day, so a daily run reads every minute since the last one. A single 1-min load sample said nothing
 * about the owner's Mac: from 04:28Z to 08:27Z on 10-23, 174 of 312 30-s samples read load 20 or more, and the watch read 2 of those minutes
 * unusable (~/work/mac-load-root-cause/metric-findings.md on us-metal02).
 */
export const MAC_WINDOW_MS = 24 * 60 * 60_000;
/**
 * The Mac's Convex watcher: `convex-watcher.mjs status --json` gives its newest push and last good push from the pm2 log, and the newest
 * mtime under convex/ says whether a change came after that good push. Both are local times in the same format, so they compare as text.
 */
export const MAC_REPO = "$HOME/Documents/Github/auto-sns-agent";
/**
 * The crawler the Mac's local Vent calls: CRAWLER_API_URL of its .cache/dev/vent-crawler.env, which `pnpm dev:crawler` writes. Its reading keeps
 * the 8787 key. With the box target it is us-metal02's :18787, and the store box runs no crawler-v3 at all: from c7b39fb7fa (11-29) crawler-v3
 * runs there only under the `local-crawler` profile, so every d12 run read the Mac's idle :8787 socat forward as a down server. A missing file
 * gives an empty URL and a 000, so it counts as down.
 */
export const MAC_CRAWLER_URL = `$(sed -n 's/^CRAWLER_API_URL=//p' "${MAC_REPO}/.cache/dev/vent-crawler.env" 2>/dev/null)`;
/**
 * The shell line that prints `convex-push <status json>` and `convex-src <newest convex/ mtime>`; `mtimes` lists each file's mtime in that format.
 * printf, not echo: dash's echo turns the `\n` escapes of a failed push's reason into newlines, so on 10-28 at 07:18Z the one-line JSON broke and
 * d1 read convex_read instead of convex_push_stale while us-metal02's watcher failed on a type error.
 */
export function convexCommand(node: string, repo: string, mtimes: string): string {
  return `(cd "${repo}" && printf 'convex-push %s\\n' "$("${node}" scripts/repo/agent/convex-watcher.mjs status --json 2>/dev/null | tr -d '\\n')"; `
    + `echo "convex-src $(find convex -type f -not -path 'convex/_generated/*' -not -path '*/node_modules/*' ${mtimes} | sort | tail -1)")`;
}
export const MAC_CONVEX_COMMAND = convexCommand("$HOME/.hermes/node/bin/node", MAC_REPO, "-exec stat -f '%Sm' -t '%Y-%m-%dT%H:%M:%S' {} +");
/**
 * This host's own Convex watcher on Linux (us-metal02), read the same way: from 10-24 07:36Z to 10-27 20:40Z each of its pushes failed on one
 * local searchCrmViews row that the narrowed schema refused, while its status read healthy. GNU find prints fractional seconds, so the time is
 * cut to the 19 characters of the pm2 log stamp.
 */
export const LOCAL_CONVEX_COMMAND = convexCommand(process.execPath, REPO, "-printf '%TY-%Tm-%TdT%TT\\n' | cut -c1-19");
/** One read-only shell line on the Mac: load averages and free memory as run detail, each dev server's HTTP code within the owner's 5 s (000 is no answer), and the Convex watcher's push state. */
export const MAC_COMMAND = ["sysctl -n vm.loadavg", "memory_pressure -Q",
  ...MAC_PORTS.map(({ port, path }) => `curl -s -o /dev/null -m ${ANSWER_TIMEOUT_MS / 1000} -w 'port ${port} %{http_code}\\n' ${port === 8787 ? MAC_CRAWLER_URL : `http://localhost:${port}`}${path}`),
  MAC_CONVEX_COMMAND, "exit 0"].join("; ");

/** The M2 Air store box, the m2-air target of auto-sns-agent ops/dev-boxes/install.sh (ops/runbooks/local-runtime.md there). */
export const STORE_BOX = "a.@100.84.91.26";
/**
 * The store box's swap ceiling.
 * measured: from 10-13 to 10-27 the Mac's Convex watcher pushed 58 times while node_memory_swap_used_bytes{box="m2-air"} read under 6.0 GB and
 * no schema eval passed its 1 s limit, and 27 times at 6.0 GB or more with 4 that did (first at 6.16 GB on 10-22), as the box's swap grew from
 * 3.8 to 8.9 GB with sandboxd at 5.4 GB and System Events at 1.2 GB (board step p560).
 */
export const STORE_SWAP_MB = 6000;
/**
 * The Docker VM's IO stall line: `full avg60` of /proc/pressure/io, the share of the last minute every task in the VM waited on IO.
 * measured: on 11-03 local Convex in the VM answered in up to 385 s and the Mac's :3210/version timed out at 10 s while full avg60 read 62%
 * (16:13Z, a crawler search-sync read of the 6.5 GB tiktok_shop_products table), and /version answered in 0.04 s at 8% once that read ended
 * (16:17Z). Host swap read 1,458 MB through it, under STORE_SWAP_MB, so only the VM's own reading showed the stall.
 */
export const STORE_VM_IO_FULL_PCT = 40;
/**
 * Swap use and the macOS memory pressure level (1 normal, 2 warn, 4 critical), then the three processes with the most memory, swapped and
 * compressed pages included, then the Docker VM's own IO pressure and swap from a throwaway container, whose /proc shows the VM kernel's, then
 * the compose crawler-v3 container's state, exit code, restart count and stop time, which the box gives no line for when it holds no such container.
 */
export const STORE_COMMAND = "sysctl -n vm.swapusage kern.memorystatus_vm_pressure_level; top -l 1 -o mem -n 3 -stats command,mem,cmprs | tail -3; "
  + "/usr/local/bin/docker run --rm alpine:latest cat /proc/pressure/io /proc/meminfo | sed -n 's/^full /vm-io-full /p; s/^SwapTotal:/vm-swap-total:/p; s/^SwapFree:/vm-swap-free:/p'; "
  + "/usr/local/bin/docker inspect -f 'crawler-v3 {{.State.Status}} {{.State.ExitCode}} {{.RestartCount}} {{.State.FinishedAt}}' "
  + "$(/usr/local/bin/docker ps -aq --filter label=com.docker.compose.service=crawler-v3) 2>/dev/null || true";
export const PRESSURE_NAMES: Record<number, string> = { 1: "normal", 2: "warn", 4: "critical" };

/** The store box's crawler-v3 container as `docker inspect` gives it: `exited`, `running`, `restarting` and so on. */
export interface CrawlerState { status: string; exitCode: number; restarts: number; finishedAt: string }

/**
 * Whether the Mac's :8787 gave no answer because someone stopped the crawler: its container exited with code 0, which `docker compose stop`
 * gives and a crash does not. A nonzero exit, a restarting container or an unread state stays a down server, as in the 4,116 restarts of 11-10 (p807).
 */
export function crawlerHeld(code: string | undefined, crawler: CrawlerState | undefined): crawler is CrawlerState {
  return code === "000" && crawler?.status === "exited" && crawler.exitCode === 0;
}

/**
 * Parses STORE_COMMAND's output: `total = 9216.00M  used = 8525.44M  free = 690.56M  (encrypted)`, the pressure level, the top lines, then the
 * VM's `vm-io-full avg10=.. avg60=..` and `vm-swap-total:`/`vm-swap-free:` kB lines, which stay unset when the VM gave no reading, and the
 * `crawler-v3 <status> <exit code> <restarts> <finished at>` line, which stays unset when the box gave none.
 */
export function parseStoreBox(text: string): { swapUsedMb: number; pressureLevel: number; top: string[]; vmIoFullPct?: number; vmSwapUsedMb?: number; crawler?: CrawlerState } {
  const lines = text.trim().split("\n");
  const swapUsedMb = Number(/used = ([\d.]+)M/.exec(lines[0] ?? "")?.[1]);
  const pressureLevel = Number(lines[1]?.trim());
  if (!Number.isFinite(swapUsedMb) || !Number.isInteger(pressureLevel) || !lines[1]?.trim()) throw new Error(`unparsed store box reading: ${text.trim().slice(0, 200)}`);
  const ioFull = /^vm-io-full avg10=[\d.]+ avg60=([\d.]+)/m.exec(text)?.[1];
  const swapTotal = /^vm-swap-total:\s*(\d+) kB/m.exec(text)?.[1];
  const swapFree = /^vm-swap-free:\s*(\d+) kB/m.exec(text)?.[1];
  const crawler = /^crawler-v3 (\S+) (-?\d+) (\d+) (\S+)\s*$/m.exec(text);
  return { swapUsedMb: Math.round(swapUsedMb), pressureLevel,
    top: lines.slice(2).filter(line => !line.startsWith("vm-") && !line.startsWith("crawler-v3 ")).map(line => line.trim().replace(/\s+/g, " ")).filter(Boolean),
    ...crawler ? { crawler: { status: crawler[1]!, exitCode: Number(crawler[2]), restarts: Number(crawler[3]), finishedAt: crawler[4]! } } : {},
    ...ioFull ? { vmIoFullPct: Number(ioFull) } : {},
    ...swapTotal && swapFree ? { vmSwapUsedMb: Math.round((Number(swapTotal) - Number(swapFree)) / 1024) } : {} };
}

/** Reads the store box over ssh. ssh exit 255 means it could not reach the box, which leaves store_box_swap_used_mb unmeasured. */
export async function measureStoreBox(deps: Pick<UptimeDeps, "exec">, at: number): Promise<{ metrics: Record<string, number>; flagged: FlaggedSlice[]; crawler?: CrawlerState }> {
  let reading: ReturnType<typeof parseStoreBox>;
  try {
    reading = parseStoreBox(await deps.exec("ssh", ["-o", "BatchMode=yes", STORE_BOX, STORE_COMMAND]));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const kind = (error as { code?: unknown }).code === 255 ? "store_box_unreachable" : "store_box_read";
    return { metrics: {}, flagged: [{ at, kind, excerpt: `Store box ${STORE_BOX}: read failed: ${message}`.slice(0, 300) }] };
  }
  const over = reading.swapUsedMb > STORE_SWAP_MB;
  const ioOver = reading.vmIoFullPct !== undefined && reading.vmIoFullPct > STORE_VM_IO_FULL_PCT;
  const pressure = PRESSURE_NAMES[reading.pressureLevel] ?? `level ${reading.pressureLevel}`;
  const vm = reading.vmIoFullPct === undefined ? "Docker VM unread"
    : `Docker VM IO full avg60 ${reading.vmIoFullPct}%${ioOver ? `, over the ${STORE_VM_IO_FULL_PCT}% line where local Convex stalled on 11-03` : ""}, VM swap ${reading.vmSwapUsedMb ?? "unread"} MB`;
  return { ...reading.crawler ? { crawler: reading.crawler } : {},
    metrics: { store_box_swap_used_mb: reading.swapUsedMb, ...reading.vmIoFullPct !== undefined ? { store_box_vm_io_full_pct: reading.vmIoFullPct } : {} },
    flagged: [{ at, kind: ioOver ? "store_box_vm_io" : over ? "store_box_swap" : "store_box", excerpt: `Store box: ${vm}; ${reading.swapUsedMb} MB host swap used${over ? `, over the ${STORE_SWAP_MB} MB line where local Convex schema evals start to pass 1 s` : ""}, memory pressure ${pressure}, top ${reading.top.join("; ")}`.slice(0, 300) }] };
}

/**
 * A Mac read with a dev server that gave no 200 is read again after this wait, so a normal pm2 restart is not a miss.
 * measured: after one pm2 restart of :5180 at 16:58:57 KST on 10-26, / refused for 11 s, timed out twice behind the seed and answered 200 from 24 s on (5180 cold answer fix, board step p506).
 */
export const MAC_RETRY_MS = 30_000;

/**
 * The watcher's newest push as convex-push-state.mjs reads it: `ok`, `failed`, `running` or `unknown`, with local times. `lastFailedAt` (from
 * auto-sns-agent 2cc9ee2e3) is the newest failed push, which a retry that starts in the same second leaves as `running`; a checkout before
 * that commit gives no `lastFailedAt`.
 */
export interface ConvexPush { outcome: string; at: string | null; reason: string | null; lastGoodAt: string | null; lastFailedAt?: string | null }
export interface ConvexReading { convexPush?: ConvexPush; convexSrc?: string }
export interface MacReading extends ConvexReading { load1: number; freePct: number; ports: Record<number, string> }

/** Parses the `convex-push <status json>` and `convex-src <newest mtime>` lines, which stay unset when the host gave no readable value. */
export function parseConvexReading(text: string): ConvexReading {
  const status = /^convex-push (\{.*\})\s*$/m.exec(text)?.[1];
  let push: ConvexPush | undefined;
  try { push = status ? (JSON.parse(status) as { push?: ConvexPush }).push : undefined; } catch { push = undefined; }
  const convexSrc = /^convex-src (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\s*$/m.exec(text)?.[1];
  return { ...(push ? { convexPush: push } : {}), ...(convexSrc ? { convexSrc } : {}) };
}

/**
 * Parses MAC_COMMAND's output: `{ 7.26 6.95 7.77 }`, `System-wide memory free percentage: 37%`, one `port <n> <code>` line per server, and
 * `convex-push <status json>` and `convex-src <newest mtime>`, which stay unset when the Mac gave no readable value.
 */
export function parseMacReading(text: string): MacReading {
  const load1 = Number(/\{\s*([\d.]+)/.exec(text)?.[1]);
  const freePct = Number(/memory free percentage:\s*(\d+)%/.exec(text)?.[1]);
  if (!Number.isFinite(load1) || !Number.isFinite(freePct)) throw new Error(`unparsed Mac reading: ${text.trim().slice(0, 200)}`);
  const ports = Object.fromEntries([...text.matchAll(/^port (\d+) (\d{3})$/gm)].map(match => [Number(match[1]), match[2]!]));
  return { load1, freePct, ports, ...parseConvexReading(text) };
}

/**
 * Whether the local Convex backend serves functions older than convex/: the watcher's newest push failed and no push succeeded after the
 * newest change under convex/. From 10-22 17:49Z to 10-27 every push failed while status read healthy, and the backend served 4-day-old
 * functions. Undefined when the Mac gave no push state or no source time.
 */
export function convexPushStale(reading: ConvexReading, where = "Mac"): { stale: boolean; detail: string } | undefined {
  const push = reading.convexPush;
  if (!push || !reading.convexSrc) return undefined;
  const failedAt = push.lastFailedAt !== undefined ? push.lastFailedAt : push.outcome === "failed" ? push.at : null;
  const failing = failedAt !== null && (!push.lastGoodAt || failedAt > push.lastGoodAt);
  const stale = failing && (!push.lastGoodAt || push.lastGoodAt < reading.convexSrc);
  const reason = failing && push.reason ? `: ${push.reason.split("\n")[0]}` : "";
  const failed = !failing ? "" : push.outcome === "failed" ? reason : ` after a push failed at ${failedAt}${reason}`;
  return { stale, detail: `Convex watcher: newest push ${push.outcome} at ${push.at ?? "?"}${failed}, last good push ${push.lastGoodAt ?? "none in the log tail"}, newest convex/ change ${reading.convexSrc} (${where} local time)` };
}

/**
 * This Linux host's own Convex watcher: convex_push_stale is 1 when a push failed after the last good one and no push succeeded after the newest
 * convex/ change. Not read on the Mac, where mac_convex_push_stale already reads the same watcher.
 */
export async function measureLocalConvex(deps: Pick<UptimeDeps, "exec" | "platform">, at: number): Promise<{ metrics: Record<string, number>; flagged: FlaggedSlice[] }> {
  if (deps.platform !== "linux") return { metrics: {}, flagged: [] };
  let text: string;
  try {
    text = await deps.exec("sh", ["-c", LOCAL_CONVEX_COMMAND]);
  } catch (error) {
    return { metrics: {}, flagged: [{ at, kind: "convex_read", excerpt: `Local Convex watcher: read failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) }] };
  }
  const convex = convexPushStale(parseConvexReading(text), "host");
  if (!convex) return { metrics: {}, flagged: [{ at, kind: "convex_read", excerpt: `Local Convex watcher: no push state or convex/ mtime in the read: ${text.trim().slice(0, 200)}` }] };
  return { metrics: { convex_push_stale: convex.stale ? 1 : 0 }, flagged: [{ at, kind: convex.stale ? "convex_stale" : "convex", excerpt: `Local ${convex.detail}`.slice(0, 300) }] };
}

/**
 * The dev servers whose Node must be the one the checkout's `.node-version` pins, which CI, staging and Vercel run: the search app and the API
 * portal. On 12-01 at 05:43 KST the us-metal02 dev portal ran the agents' own Node 26.12.1, whose fetch offers HTTP/2, and an aborted call on it
 * ended the process (nodejs/undici#6143), while Node 24 never offers HTTP/2. Since auto-sns-agent 8760fabae, scripts/dev/run-app.mjs runs each
 * box-dev container under the pinned Node.
 */
export const DEV_NODE_PORTS = [5174, 5175] as const;

/**
 * One shell line that prints `pin <.node-version>` and, per port, `node <port> <version>` of the node processes that listen on it (`unread` when
 * none does). A port with several listeners, such as the Mac's search vite and the dev-guard.mjs forward on its tailnet address, names the first
 * one off the pin. Linux reads the listener's binary from /proc, and macOS from lsof's txt entry, so a node that `node` on PATH would not name
 * still shows.
 */
export function devNodeCommand(platform: NodeJS.Platform, repo: string, ports: readonly number[]): string {
  const pids = platform === "darwin" ? `lsof -nP -iTCP:$p -sTCP:LISTEN -t` : `ss -ltnpH "sport = :$p" | grep -o 'pid=[0-9]*' | cut -d= -f2`;
  const exe = platform === "darwin" ? `lsof -a -p "$pid" -d txt -Fn | sed -n 's/^n//p' | head -1` : `readlink /proc/$pid/exe`;
  return `pin=$(cat "${repo}/.node-version"); printf 'pin %s\\n' "$pin"; for p in ${ports.join(" ")}; do v=unread; for pid in $(${pids}); do `
    + `exe=$(${exe}); case "$exe" in */node) n=$("$exe" -v); { [ "$v" = unread ] || [ "$n" != "v$pin" ]; } && v=$n;; esac; done; echo "node $p $v"; done`;
}

/** Parses devNodeCommand's output into the pinned version and each port's node version, `unread` for a port no node listens on. */
export function parseDevNode(text: string): { pin: string; nodes: Record<number, string> } {
  const pin = /^pin (\d+\.\d+\.\d+)\s*$/m.exec(text)?.[1];
  if (!pin) throw new Error(`no .node-version in the read: ${text.trim().slice(0, 200)}`);
  return { pin, nodes: Object.fromEntries([...text.matchAll(/^node (\d+) (\S+)\s*$/gm)].map(match => [Number(match[1]), match[2]!])) };
}

/** One machine's DEV_NODE_PORTS servers: the ports a node listens on, the ones off the pin, and the run detail line. */
function devNodeSlice(where: string, reading: ReturnType<typeof parseDevNode>, at: number): { read: number; off: number; slice: FlaggedSlice } {
  const read = DEV_NODE_PORTS.filter(port => reading.nodes[port] && reading.nodes[port] !== "unread");
  const off = read.filter(port => reading.nodes[port] !== `v${reading.pin}`);
  const list = DEV_NODE_PORTS.map(port => `:${port} ${reading.nodes[port] ?? "unread"}`).join(", ");
  const excerpt = `${where} dev servers run ${list}; .node-version pins ${reading.pin}${off.length ? `, so ${off.map(port => `:${port}`).join(" and ")} run another Node than CI and prod` : ""}`;
  return { read: read.length, off: off.length, slice: { at, kind: off.length ? "dev_node_off_pin" : "dev_node", excerpt: excerpt.slice(0, 300) } };
}

/**
 * dev_node_off_pin: how many DEV_NODE_PORTS servers run a Node other than their checkout's `.node-version`. A Linux host reads its own and the
 * Mac's, whose pm2 names the pinned node as each app's interpreter since auto-sns-agent's ecosystem.config.cjs change of 12-01; before it, the
 * Mac's search ran ~/.hermes/node 26.12.1. A Mac that ssh does not reach adds a mac_dev_node_read line and no count.
 */
export async function measureDevNode(deps: Pick<UptimeDeps, "exec" | "platform">, at: number): Promise<{ metrics: Record<string, number>; n: number; flagged: FlaggedSlice[] }> {
  const where = deps.platform === "darwin" ? "Mac" : "Host";
  let local: ReturnType<typeof devNodeSlice>;
  try {
    local = devNodeSlice(where, parseDevNode(await deps.exec("sh", ["-c", devNodeCommand(deps.platform, REPO, DEV_NODE_PORTS)])), at);
  } catch (error) {
    return { metrics: {}, n: 0, flagged: [{ at, kind: "dev_node_read", excerpt: `${where} dev Node: read failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) }] };
  }
  const slices = [local];
  const flagged = [local.slice];
  if (deps.platform === "linux") {
    try {
      const mac = devNodeSlice("Mac", parseDevNode(await deps.exec("ssh", ["-o", "BatchMode=yes", MAC_HOST, devNodeCommand("darwin", MAC_REPO, DEV_NODE_PORTS)])), at);
      slices.push(mac);
      flagged.push(mac.slice);
    } catch (error) {
      flagged.push({ at, kind: "mac_dev_node_read", excerpt: `Mac dev Node: read failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) });
    }
  }
  const read = slices.reduce((sum, one) => sum + one.read, 0);
  const off = slices.reduce((sum, one) => sum + one.off, 0);
  return { metrics: read ? { dev_node_off_pin: off } : {}, n: read, flagged };
}

/** Each Mac dev server that gave no 200, in plain words, less a crawler API stopped on purpose (crawlerHeld). */
export function macDown(reading: MacReading, crawler?: CrawlerState): string[] {
  return MAC_PORTS.filter(({ port }) => reading.ports[port] !== "200" && !(port === 8787 && crawlerHeld(reading.ports[port], crawler)))
    .map(({ port, name }) => `${name} :${port} gave ${reading.ports[port] === "000" || !reading.ports[port] ? "no answer" : `HTTP ${reading.ports[port]}`}`);
}

/**
 * The distinct clock minutes of `lines` that carry a Mac reading, how many of them read unusable, and in how many each miss showed. The
 * watch writes more than one line in some minutes: on 10-27 it wrote 20:16:10Z and 20:16:30Z, both unusable, and counting lines read
 * 13 unusable minutes as 14. A minute is judged as d7 judges it, with whole-system.ts `swapFellAt`, so the 10:27Z minute of 11-25 that swapped
 * out 7,690 pages a second at pressure 1 while swap fell from 12.3 to 9.2 GB reads usable here too.
 */
export function macUnusableMinutes(lines: readonly WatchLine[]): { read: number; unusable: number; by: Partial<Record<UsableMiss, number>>; lastAt?: number;
  ledBy?: Record<string, number>; lastGroups?: Partial<Record<MemoryGroupId, number>>; lastRise?: { label: string; gb: number } } {
  const read = new Set<number>();
  let lastAt: number | undefined;
  let lastGroups: Partial<Record<MemoryGroupId, number>> | undefined;
  let lastRise: { label: string; gb: number } | undefined;
  let before: ReadonlyMap<string, number> = new Map();
  const missedIn = new Map<number, Set<UsableMiss>>();
  const leader = new Map<number, string>();
  const swapFell = swapFellAt(lines);
  for (const line of lines) {
    const view = hostViews(line).find(candidate => candidate.name === MAC_HOST);
    const usable = view?.usable;
    // The Mac writes no Linux reading, so a Linux one named the Mac is another box's (whole-system.ts UNNAMED_LINUX_HOST).
    if (!view || !usable || isLinuxReading(usable)) continue;
    const minute = Math.floor(Date.parse(line.at) / 60_000);
    read.add(minute);
    const previous = before;
    before = new Map((usable.owners ?? []).map(owner => [owner.label, owner.gb]));
    const missed = unusable(usable, swapFell(line, view));
    if (!missed.length) continue;
    const rise = (usable.owners ?? []).map(owner => ({ label: owner.label, gb: Math.round((owner.gb - (previous.get(owner.label) ?? 0)) * 100) / 100 }))
      .sort((a, b) => b.gb - a.gb)[0];
    missedIn.set(minute, new Set([...missedIn.get(minute) ?? [], ...missed]));
    const top = usable.owners?.[0];
    const rig = view?.jobRigs?.[0];
    if (top) leader.set(minute, rig && RIG_GROUPS.includes(groupOf(top.owner)) ? `${top.label} (job rig ~/${rig.dir.slice(0, 50)})` : top.label);
    if (Date.parse(line.at) >= (lastAt ?? 0)) { lastGroups = usable.groups; lastRise = previous.size && rise && rise.gb > 0 ? rise : undefined; }
    lastAt = Math.max(lastAt ?? 0, Date.parse(line.at));
  }
  const by: Partial<Record<UsableMiss, number>> = {};
  for (const misses of missedIn.values()) for (const miss of misses) by[miss] = (by[miss] ?? 0) + 1;
  const ledBy: Record<string, number> = {};
  for (const label of leader.values()) ledBy[label] = (ledBy[label] ?? 0) + 1;
  return { read: read.size, unusable: missedIn.size, by, ...lastAt === undefined ? {} : { lastAt }, ...leader.size ? { ledBy } : {}, ...lastGroups ? { lastGroups } : {}, ...lastRise ? { lastRise } : {} };
}

/**
 * Who held the Mac's memory in its red minutes, so the chat can tell the owner his own tabs from agent load with no code job: each red minute's
 * largest feed owner, and the groups of the newest one. On 11-04 the one new red minute (03:54:30Z, 8,014 swapouts a second) had browsers at
 * 28.4 GB with his own Google Chrome at 21.5 GB and agents at 3.3 GB, while the 43 minutes before it were MPS runs a job started (board step p754).
 * A largest owner the feed names by its script or app (RIG_GROUPS) carries the minute's largest job rig, whose dir names the job's session:
 * at 11:12:30Z on 11-08 a us-metal02 job's check over ssh read only as "bash". The newest red minute also names the owner that rose most since
 * the line before: at 06:16:30Z on 11-26 Google Chrome stayed at 16.75 GB while a 5180 designer job's vitest over ssh rose to 7.47 GB as
 * sshd-session, and the excerpt named only Chrome.
 */
export function macRedHolders(day: ReturnType<typeof macUnusableMinutes>): string {
  const led = Object.entries(day.ledBy ?? {}).sort((a, b) => b[1] - a[1]).map(([label, n]) => `${label} in ${n}`).join(", ");
  const groups = Object.entries(day.lastGroups ?? {}).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0)).map(([group, gb]) => `${group} ${gb} GB`).join(", ");
  const rise = day.lastRise ? `, where ${day.lastRise.label} rose most since the line before, by ${day.lastRise.gb} GB` : "";
  const newest = day.lastAt === undefined ? "" : `the newest at ${new Date(day.lastAt).toISOString().slice(11, 19)}Z${groups ? ` with ${groups}` : ""}${rise}`;
  return [led && `largest owner ${led}`, newest].filter(Boolean).join("; ");
}

/**
 * What measureMac read: the Mac's metrics and flagged lines, and for mac_unusable_min its 24 h window and the time of its newest unusable
 * minute, so d9 reads red minutes that only wait to leave the window as a lagging count (`PrecheckOutput.lastEventAt`).
 */
export interface MacResult extends Pick<PrecheckOutput, "lastEventAt" | "windowMs"> { metrics: Record<string, number>; flagged: FlaggedSlice[]; n: Record<string, number> }

/**
 * Reads the Mac over ssh (or in place when this run is on the Mac). ssh exits 255 when it cannot reach the host, which is a sleeping or
 * offline Mac: that sets mac_unreachable and leaves mac_servers_not_answering unmeasured. An ssh that exec's 30 s timeout killed counts the
 * same, because 5 of ops guy's 154 d1 runs read mac_read that way while the Mac slept. mac_unusable_min comes from the watch lines either way.
 * When the Mac also answers no tailscale ping, the run flags it `host_away`, so the runner reruns it once the Mac is back (sw factory's
 * `hostBackDue` since 12-05), and measureUptime keeps the last read for the Mac servers light until then. Since
 * c97f586c (11-02) a run that leaves a counted metric unmeasured reads error, and ops guy's d1 left mac_servers_not_answering unmeasured on
 * every run the Mac slept through with no host_away item, so those runs read error with no host-back rerun.
 * `crawler` is the store box's crawler-v3 state from measureStoreBox, which tells a stopped crawler from a down one.
 */
export async function measureMac(deps: Pick<UptimeDeps, "exec" | "platform" | "watch" | "wait" | "macAway">, at: number,
  crawler: Promise<CrawlerState | undefined> = Promise.resolve(undefined)): Promise<MacResult> {
  const day = macUnusableMinutes(await deps.watch().catch(() => []));
  const windows: Pick<MacResult, "lastEventAt" | "windowMs"> = day.read
    ? { windowMs: { mac_unusable_min: MAC_WINDOW_MS }, ...day.lastAt === undefined ? {} : { lastEventAt: { mac_unusable_min: day.lastAt } } } : {};
  const usable: FlaggedSlice = day.read
    ? { at, kind: day.unusable ? "mac_unusable" : "mac_usable", excerpt: `Mac: ${day.unusable} of ${day.read} watched minutes in the last 24 h read unusable${day.unusable ? ` (${Object.entries(day.by).map(([miss, n]) => `${miss} ${n}`).join(", ")}${macRedHolders(day) ? `; ${macRedHolders(day)}` : ""})` : ""}` }
    : { at, kind: "mac_read", excerpt: "Mac: the usable watch holds no Mac minute in the last 24 h" };
  const watched = day.read ? { mac_unusable_min: day.unusable } : {};
  const n = (ports: number) => ({ mac_unusable_min: day.read, mac_servers_not_answering: ports });
  const read = () => deps.platform === "darwin" ? deps.exec("sh", ["-c", MAC_COMMAND]) : deps.exec("ssh", [MAC_HOST, MAC_COMMAND]);
  let text: string;
  let held: CrawlerState | undefined;
  try {
    text = await read();
    held = await crawler;
    if (macDown(parseMacReading(text), held).length) {
      await deps.wait(MAC_RETRY_MS);
      text = await read();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failed = error as { code?: unknown; killed?: unknown; signal?: unknown };
    if (failed.code === 255 || failed.killed === true || typeof failed.signal === "string") {
      const away = await deps.macAway?.("its dev servers were", at).catch(() => undefined);
      return { ...windows, n: n(0), metrics: { ...watched, mac_unreachable: 1 }, flagged: [usable, { at, kind: "mac_unreachable", excerpt: `Mac: ssh ${MAC_HOST} could not reach it (asleep or offline), so its dev servers were not read: ${message}`.slice(0, 300) },
        ...away ? [away] : []] };
    }
    return { ...windows, n: n(0), metrics: watched, flagged: [usable, { at, kind: "mac_read", excerpt: `Mac: read failed: ${message}`.slice(0, 300) }] };
  }
  const reading = parseMacReading(text);
  const down = macDown(reading, held);
  const stopped: FlaggedSlice[] = crawlerHeld(reading.ports[8787], held)
    ? [{ at, kind: "crawler_stopped", excerpt: `Mac: crawler API :8787 gave no answer because its crawler-v3 container on the store box was stopped on purpose (exited 0 at ${held.finishedAt}, ${held.restarts} restarts), so it is not counted down` }] : [];
  const summary = `load ${reading.load1}, ${reading.freePct}% memory free, ${MAC_PORTS.map(({ port }) => `:${port} ${reading.ports[port] ?? "unread"}`).join(", ")}`;
  const convex = convexPushStale(reading);
  const convexFlag: FlaggedSlice = convex
    ? { at, kind: convex.stale ? "mac_convex_stale" : "mac_convex", excerpt: convex.detail.slice(0, 300) }
    : { at, kind: "mac_read", excerpt: `Mac: no Convex watcher push state or convex/ mtime in the read: ${(/^convex-(push|src).*$/gm.exec(text)?.[0] ?? "no convex lines").slice(0, 200)}` };
  return { ...windows, n: n(MAC_PORTS.length), metrics: { ...watched, mac_servers_not_answering: down.length, mac_unreachable: 0, ...(convex ? { mac_convex_push_stale: convex.stale ? 1 : 0 } : {}) },
    flagged: [usable, { at, kind: down.length ? "mac_down" : "mac_answer", excerpt: (down.length ? `Mac dev servers not answering 200: ${down.join(", ")} (${summary})` : `Mac dev servers answer: ${summary}`).slice(0, 300) }, ...stopped, convexFlag] };
}

/** pm2 processes whose restarts the duty counts. The wiki counts here only where pm2 runs it. */
export const PM2_NAMES = ["llm-wiki", "search"] as const;

/** Runs a program with no shell and gives its stdout. */
export type Exec = (file: string, args: readonly string[], env?: Record<string, string>) => Promise<string>;
/** `platform` is the OS of the host whose pm2 and localhost services this run measures; `read` gives a file's text or throws; `watch` gives the last 24 h of Mac usable watch lines; `wait` sleeps. */
export interface UptimeDeps { fetch: typeof fetch; exec: Exec; read: (path: string) => Promise<string>; platform: NodeJS.Platform; now: () => number; watch: () => Promise<WatchLine[]>; wait: (ms: number) => Promise<void>;
  pm2: { bin: string; home: string }; env: Record<string, string>; wiki: string;
  /** The `host_away` item when the Mac ssh could not reach answers no tailscale ping either (mac-reach.ts `macSilent`); absent in tests that fake no Tailscale. */
  macAway?: (what: string, at: number) => Promise<FlaggedSlice | undefined>;
  /** The newest time from `since` on that the Mac usable watch holds a Mac reading (`macLastSeen`), which dates "Mac away since" on the Mac servers light. */
  macSeen?: (since: number) => Promise<number | undefined> }
/** The restart count per pm2 process name or systemd unit, kept between runs; a unit also keeps its InvocationID, which changes at each start. */
export interface UptimeState { restarts: Record<string, { restartTime: number; at: number; invocation?: string }>;
  /** The newest run that read the Mac's dev servers and how many gave no 200 then; absent until one did. */
  mac?: MacLastRead }
/** When a run last read the Mac's dev servers, and how many of them gave no 200 then. */
export interface MacLastRead { at: number; down: number }
/**
 * What the helper writes: the precheck output, plus the Mac's last read for the Mac servers light, and `macAway` when this run found the Mac
 * away (a `host_away` item) and left its servers unread, with `since` the newest minute the Mac usable watch saw it awake after that read.
 */
export type UptimeOutput = PrecheckOutput & { macLastRead?: MacLastRead; macAway?: { since?: number } };

/** The newest watch line that carries a reading of the Mac itself, as macUnusableMinutes counts one, or undefined. */
export function macLastSeen(lines: readonly WatchLine[]): number | undefined {
  let seen: number | undefined;
  for (const line of lines) {
    const usable = hostViews(line).find(candidate => candidate.name === MAC_HOST)?.usable;
    if (usable && !isLinuxReading(usable)) seen = Math.max(seen ?? 0, Date.parse(line.at));
  }
  return seen;
}

/**
 * Days with no read of the Mac's dev servers before their light turns red. The duty runs once a day at 08:08 KST, and until 12-05 sw
 * factory's runner (apps/chat) started no rerun when the Mac woke, unlike the Prime chat's host-back rerun. The Mac was asleep at all 8
 * scheduled runs from 11-28 to 12-04, while the Mac usable watch saw it awake on 25 of the 27 days from 11-08 to 12-04. So the light read
 * "not measured" from 11-28 17:14 KST to 12-05 and nobody saw that its servers went unread. The runner reruns such a run now
 * (`hostBackDue` in apps/chat/server/boards.ts). A run that finds the Mac away reads amber "Mac away since <time>" instead, and only a
 * run that reached the Mac and still could not read its servers turns red from this many days.
 */
export const MAC_UNREAD_DAYS = 3;
/** The Mac servers light's labels, newest first: it read "mac servers not answering" until 11-30. */
const MAC_SERVERS_LABELS = ["Mac dev servers not answering", "mac servers not answering"];

/**
 * The Mac's last read from the runs in LAST_RUNS_FILE, newest first: the newest run whose Mac servers light read a number. It seeds a
 * STATE_FILE written before the state kept `mac`.
 */
export function macLastReadOf(lastRuns: unknown): MacLastRead | undefined {
  if (!Array.isArray(lastRuns)) return undefined;
  for (const run of lastRuns as { at?: unknown; lights?: unknown }[]) {
    if (typeof run?.at !== "number" || !Array.isArray(run.lights)) continue;
    const read = (run.lights as Light[]).find(one => MAC_SERVERS_LABELS.includes(one?.label) && typeof one.value === "number");
    if (read) return { at: run.at, down: read.value as number };
  }
  return undefined;
}
interface Pm2Process { name?: string; pid?: number; pm2_env?: { restart_time?: number; status?: string } }

/**
 * Whether the page answers 200, how long it took, and the first line of any other answer's body; a timeout or a network error is no answer.
 * The wiki is probed at its public URL, so the request carries the tailnet Host header that Vite's server.allowedHosts checks
 * (from 02:42Z on 10-18 it answered 403 "Blocked request. This host ... is not allowed" there while 127.0.0.1:5176 answered 200).
 */
export async function probe(deps: Pick<UptimeDeps, "fetch" | "now">, url: string): Promise<{ status: number; ms: number; error?: string; body?: string }> {
  const start = deps.now();
  try {
    const response = await deps.fetch(url, { signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS), redirect: "manual" });
    const text = await response.text();
    if (response.status === 200) return { status: 200, ms: deps.now() - start };
    return { status: response.status, ms: deps.now() - start, body: text.trim().split("\n")[0]!.slice(0, 200) };
  } catch (error) {
    return { status: 0, ms: deps.now() - start, error: error instanceof Error ? error.message : String(error) };
  }
}

/** The measured host's load averages and swap in use, for the line a down service gets: sysctl on macOS, /proc on Linux. */
export async function hostLoad(deps: Pick<UptimeDeps, "exec" | "read" | "platform">): Promise<string> {
  if (deps.platform === "darwin") return (await deps.exec("sysctl", ["-n", "vm.loadavg", "vm.swapusage"])).replace(/\s+/g, " ").trim();
  const [loadavg, meminfo] = await Promise.all([deps.read("/proc/loadavg"), deps.read("/proc/meminfo")]);
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(meminfo)?.[1] ?? NaN);
  return `${loadavg.trim().split(/\s+/).slice(0, 3).join(" ")}, swap used ${Math.round((kb("SwapTotal") - kb("SwapFree")) / 1024)} MB of ${Math.round(kb("SwapTotal") / 1024)} MB`;
}

/** Restarts since the last run. A pm2 count lower than the saved one means pm2 itself started over, so all of today's count is new. */
export function restartsSince(previous: { restartTime: number } | undefined, restartTime: number): number {
  if (!previous) return 0;
  return restartTime >= previous.restartTime ? restartTime - previous.restartTime : restartTime;
}

/**
 * Restarts of the wiki container since the last run. Docker's RestartCount counts the restarts its restart policy made and goes back to 0 at a
 * manual restart, and StartedAt changes at every start, so a new StartedAt with no RestartCount rise is one manual restart.
 */
export function containerRestartsSince(previous: { restartTime: number; invocation?: string } | undefined, restartCount: number, startedAt: string): number {
  if (!previous || previous.invocation === startedAt) return 0;
  return Math.max(1, restartCount >= previous.restartTime ? restartCount - previous.restartTime : restartCount + 1);
}

/** The wiki container when this host runs it: its pids from its cgroup, its restart count, its start time and its cgroup's memory.current. */
export async function devContainer(deps: Pick<UptimeDeps, "exec" | "read" | "platform">, name: string): Promise<{ pids: number[]; restartCount: number; startedAt: string; memoryCurrentMb: number } | undefined> {
  if (deps.platform !== "linux") return undefined;
  let inspect: string;
  try {
    inspect = await deps.exec("docker", ["inspect", "-f", "{{.State.Running}} {{.State.Pid}} {{.RestartCount}} {{.State.StartedAt}}", name]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || /no such (object|container)/i.test(String(error))) return undefined;
    throw error;
  }
  const [running, pid, restartCount, startedAt] = inspect.trim().split(" ");
  if (running !== "true" || !pid || pid === "0") throw new Error(`${name} is not running (${inspect.trim()})`);
  const cgroup = /^0::(\/\S+)$/m.exec(await deps.read(`/proc/${pid}/cgroup`))?.[1];
  if (!cgroup) throw new Error(`${name}: no cgroup v2 line in /proc/${pid}/cgroup`);
  const pids = (await deps.read(`/sys/fs/cgroup${cgroup}/cgroup.procs`)).split("\n").filter(Boolean).map(Number);
  const memoryCurrent = Number((await deps.read(`/sys/fs/cgroup${cgroup}/memory.current`)).trim());
  return { pids, restartCount: Number(restartCount), startedAt: startedAt ?? "", memoryCurrentMb: Math.round(memoryCurrent / 1024 / 1024) };
}

/** KEY=value lines of a dotenv file; quotes and a trailing ` # comment` are dropped. */
export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    env[match[1]!] = match[2]!.replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return env;
}

/** Each service's base URL key, read from that service's own env file. */
export async function readServiceEnv(read: (path: string) => Promise<string>): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const service of SERVICES) {
    if ("url" in service) continue;
    const value = parseEnv(await read(service.envFile).catch(() => ""))[service.envKey];
    if (value !== undefined) env[service.envKey] = value;
  }
  return env;
}

/** The URL to probe, or why the service is not probed: off by design (the app uses a remote one) or a config error. */
export function target(service: Service, env: Record<string, string>): { url: string } | { off: string } | { error: string } {
  if ("url" in service) return { url: service.url };
  const base = env[service.envKey];
  if (!base || base.startsWith("encrypted:")) return { error: `${service.envKey} is not set in plain text in ${service.envFile}` };
  const host = URL.canParse(base) ? new URL(base).hostname : "";
  if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) return { off: `stopped by design: ${service.envFile} sets ${service.envKey}=${base}, not a local ${service.key}` };
  return { url: base.replace(/\/+$/, "") + service.path };
}

/**
 * Why a down local crawler does not answer, read from the newest boot of each compose `crawler-v3` container (`docker logs --since` its
 * StartedAt): the supervisor's line with UNKNOWN_REVISION_MARKER (apps/crawler-v3/src/run/supervisor.py), which names a database revision
 * that no file in apps/crawler-v3/alembic/versions holds. On 10-29 the crawler restarted on '0238_brand_lists', a draft another job applied
 * and moved out of the checkout, and every /profile on :5174 answered profile:null while this duty only read the crawler as not answering.
 */
export const CRAWLER_SERVICE = "crawler-v3";
export const UNKNOWN_REVISION_MARKER = "unknown alembic revision";

/** The newest unknown-revision line of a container log, from "bootstrap failed" on, else undefined. */
export function unknownRevisionLine(log: string): string | undefined {
  const line = log.split("\n").findLast(candidate => candidate.includes(UNKNOWN_REVISION_MARKER));
  if (line === undefined) return undefined;
  const start = line.indexOf("bootstrap failed");
  return (start < 0 ? line : line.slice(start)).trim();
}

export async function crawlerBootCause(deps: Pick<UptimeDeps, "exec">): Promise<string | undefined> {
  const names = (await deps.exec("docker", ["ps", "-a", "--filter", `label=com.docker.compose.service=${CRAWLER_SERVICE}`, "--format", "{{.Names}}"]))
    .split("\n").map(name => name.trim()).filter(Boolean);
  for (const name of names) {
    const started = (await deps.exec("docker", ["inspect", "-f", "{{.State.StartedAt}}", name])).trim();
    const line = unknownRevisionLine(await deps.exec("docker", ["logs", "--since", started, name]));
    if (line) return `container ${name}: ${line}`;
  }
  return undefined;
}

/**
 * Why a pm2 dev app that answers 5xx fails: the newest `Error:` line of its pm2 error log, which keeps the time stamp, and for a missing
 * module the importer's `git status --porcelain` line. On 10-29 the 20:40Z take-in 5b30292754 deleted apps/search/src/lib/org-access-claim.ts
 * while an uncommitted edit of org-access.ts still imported it, and :5174 answered `{"message":"Internal Error"}` on every page, a body that
 * names nothing.
 */
export function newestErrorLine(log: string): string | undefined {
  return log.split("\n").findLast(line => /^\d{4}-\d\d-\d\dT[\d:]+: \w*Error: /.test(line))?.trim();
}

export async function devServerCause(deps: Pick<UptimeDeps, "read" | "exec" | "pm2">, app: string): Promise<string | undefined> {
  const line = newestErrorLine(await deps.read(join(deps.pm2.home, "logs", `${app}-error.log`)));
  if (!line) return undefined;
  const importer = /imported from '([^']+)'/.exec(line)?.[1];
  if (!importer) return line;
  const status = (await deps.exec("git", ["-C", dirname(importer), "status", "--porcelain", "--", importer]).catch(() => "")).trimEnd();
  return `${line}; importer ${status ? `has uncommitted work (git status '${status.slice(0, 2)}')` : "matches HEAD"}`;
}

/** A time as `2026-12-05 17:41 KST`, or its date alone. */
const kst = (at: number, minutes = false): string => new Date(at + 9 * 3_600_000).toISOString().slice(0, minutes ? 16 : 10).replace("T", " ") + " KST";

/**
 * The Mac servers light: the count when this run read them. A run that found the Mac away (`macAway`) shows amber "Mac away since <time>"
 * with the last read, however long ago, because a read skipped on a sleeping Mac says nothing about its servers: from 11-28 to 12-06 the
 * light read red "not read for 7 days, 0 on 2026-11-28" on 20 runs, each of which found the Mac asleep or in a dark wake (fable auditor,
 * 12-06). Any other unread run shows how long ago a run last read them (`MacLastRead`), amber for under MAC_UNREAD_DAYS days and red from
 * then on, or red when no run on record read them, because then the read itself is broken.
 */
export function macServersLight({ metrics, n, macLastRead, macAway }: Pick<UptimeOutput, "metrics" | "n" | "macLastRead" | "macAway">, now: number): Light {
  const label = MAC_SERVERS_LABELS[0]!;
  const read = light(label, metrics.mac_servers_not_answering, "<=", 0, "", typeof n === "object" ? (n as Record<string, number>).mac_servers_not_answering : undefined);
  if (read.value !== "not measured") return read;
  const target = `at most 0, read within ${MAC_UNREAD_DAYS} days`;
  if (macAway) {
    const since = macAway.since ?? macLastRead?.at;
    const last = macLastRead ? `last read ${macLastRead.down} on ${kst(macLastRead.at)}` : "no read on record";
    return { label, value: `Mac away${since === undefined ? "" : ` since ${kst(since, true)}`}, ${last}`, target, color: "amber" };
  }
  if (!macLastRead) return { label, value: "no read on record", target, color: "red" };
  const days = Math.floor((now - macLastRead.at) / 86_400_000);
  return { label, value: `not read for ${days} day${days === 1 ? "" : "s"}, ${macLastRead.down} on ${kst(macLastRead.at)}`, target, color: days >= MAC_UNREAD_DAYS ? "red" : "amber" };
}

/** The card's lights, headline first. A number the run left out, or read over 0 things, is amber "not measured". */
export function uptimeLights({ metrics, n, macLastRead, macAway }: UptimeOutput, now = Date.now()): Light[] {
  const count = (key: string): number | undefined => typeof n === "object" ? (n as Record<string, number>)[key] : undefined;
  return [
    light("local servers not answering", metrics.servers_not_answering, "<=", 0, "", count("servers_not_answering")),
    light("minutes his Mac was unusable, 24 h", metrics.mac_unusable_min, "<=", 0, " min", count("mac_unusable_min")),
    macServersLight({ metrics, ...n === undefined ? {} : { n }, ...macLastRead ? { macLastRead } : {}, ...macAway ? { macAway } : {} }, now),
    light("swap used on the M2 Air store box", metrics.store_box_swap_used_mb, "<=", 6000, " MB", count("store_box_swap_used_mb")),
    light("dev servers off the .node-version Node", metrics.dev_node_off_pin, "<=", 0, "", count("dev_node_off_pin")),
  ];
}

export async function measureUptime(deps: UptimeDeps, previous: UptimeState | undefined): Promise<{ output: UptimeOutput; state?: UptimeState }> {
  const flagged: FlaggedSlice[] = [];
  const metrics: Record<string, number> & { servers_not_answering: number; restarts: number } = { servers_not_answering: 0, restarts: 0 };
  const at = deps.now();
  const store = measureStoreBox(deps, at);
  const mac = measureMac(deps, at, store.then(result => result.crawler, () => undefined)).catch((error: unknown): Awaited<ReturnType<typeof measureMac>> =>
    ({ metrics: {}, n: { mac_unusable_min: 0, mac_servers_not_answering: 0 }, flagged: [{ at, kind: "mac_read", excerpt: `Mac: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) }] }));
  const localConvex = measureLocalConvex(deps, at);
  const devNode = measureDevNode(deps, at);
  const answers = await Promise.all([{ key: "wiki", url: deps.wiki + "/" }, ...SERVICES].map(async (service): Promise<FlaggedSlice> => {
    const where = target(service, deps.env);
    if ("off" in where) return { at, kind: "by_design", excerpt: `${service.key}: ${where.off}` };
    if ("error" in where) return { at, kind: "down", excerpt: `${service.key}: ${where.error}` };
    const answer = await probe(deps, where.url);
    if (answer.status === 200) return { at, kind: "answer", excerpt: `${service.key}: GET ${where.url} gave 200 in ${answer.ms} ms` };
    const body = answer.body ? `: ${answer.body}` : "";
    return { at, kind: "down", excerpt: `${service.key}: GET ${where.url} gave ${answer.error ?? `HTTP ${answer.status}`} after ${answer.ms} ms${body}` };
  }));
  metrics.servers_not_answering = answers.filter(answer => answer.kind === "down").length;
  flagged.push(...answers);
  if (answers.some(answer => answer.kind === "down" && answer.excerpt.startsWith("crawler:"))) {
    const cause = await crawlerBootCause(deps).catch((error: unknown) => `container log read failed: ${error instanceof Error ? error.message : String(error)}`);
    if (cause) flagged.push({ at, kind: "crawler_boot", excerpt: `crawler: ${cause}`.slice(0, 300) });
  }
  for (const app of ["search", "api-portal"]) {
    if (!answers.some(answer => answer.kind === "down" && answer.excerpt.startsWith(`${app}: GET`))) continue;
    const cause = await devServerCause(deps, app).catch((error: unknown) => `pm2 error log read failed: ${error instanceof Error ? error.message : String(error)}`);
    if (cause) flagged.push({ at, kind: "dev_error", excerpt: `${app}: ${cause}` });
  }
  const { metrics: macMetrics, flagged: macFlagged, n: macN, ...windows } = await mac;
  Object.assign(metrics, macMetrics);
  flagged.push(...macFlagged);
  const macRead: MacLastRead | undefined = typeof macMetrics.mac_servers_not_answering === "number" ? { at, down: macMetrics.mac_servers_not_answering } : previous?.mac;
  let macAway: UptimeOutput["macAway"];
  if (typeof macMetrics.mac_servers_not_answering !== "number") {
    if (macFlagged.some(item => item.kind === HOST_AWAY && item.host === MAC_HOST)) {
      const seen = await deps.macSeen?.(macRead?.at ?? at - MAC_WINDOW_MS).catch(() => undefined);
      const since = Math.max(seen ?? 0, macRead?.at ?? 0);
      macAway = since ? { since } : {};
    }
    const away = macAway ? `the Mac is away${macAway.since ? ` since ${new Date(macAway.since).toISOString()}` : ""}` : "";
    flagged.push({ at, kind: "mac_unread", excerpt: macRead
      ? `Mac dev servers were last read at ${new Date(macRead.at).toISOString()} (${macRead.down} not answering); ${away ? `${away}, so ` : ""}the runner reruns this duty once the Mac is back`
      : `Mac dev servers: no run on record read them${away ? `; ${away}` : ""}` });
  }
  const extra = { ...macRead ? { macLastRead: macRead } : {}, ...macAway ? { macAway } : {} };
  const storeResult = await store;
  Object.assign(metrics, storeResult.metrics);
  flagged.push(...storeResult.flagged);
  const convexResult = await localConvex;
  Object.assign(metrics, convexResult.metrics);
  flagged.push(...convexResult.flagged);
  const devNodeResult = await devNode;
  Object.assign(metrics, devNodeResult.metrics);
  flagged.push(...devNodeResult.flagged);
  if (metrics.servers_not_answering) {
    const load = await hostLoad(deps).catch((error: unknown) => `unread: ${String(error)}`);
    flagged.push({ at, kind: "mac", excerpt: `${deps.platform === "darwin" ? "Mac" : "Host"} at the probe: load ${load}`.slice(0, 300) });
  }

  // One count per metric, so a met run on a source that failed reads n = 0 (agent factory's d7 `no_sample_size`, 11-26).
  const n: Record<string, number> & { restarts: number } = { servers_not_answering: answers.filter(answer => answer.kind !== "by_design").length, ...macN,
    store_box_swap_used_mb: "store_box_swap_used_mb" in metrics ? 1 : 0, convex_push_stale: "convex_push_stale" in metrics ? 1 : 0,
    dev_node_off_pin: devNodeResult.n, restarts: 0 };
  const state: UptimeState = { restarts: {}, ...macRead ? { mac: macRead } : {} };
  const memory = (where: string, pids: readonly number[], mb: number, extra = "") => {
    metrics.wiki_footprint_mb = mb;
    flagged.push({ at, kind: mb > CAP_MB ? "memory" : "wiki_memory", excerpt: `wiki: ${where} (pids ${pids.join(", ")}) holds ${mb} MB of Pss and SwapPss${extra}${mb > CAP_MB ? `, over the ${CAP_MB} MB cap` : ""}`.slice(0, 300) });
  };
  const count = (name: string, restarts: number, before: { restartTime: number; at: number } | undefined, restartTime: number, what: string) => {
    metrics.restarts += restarts;
    n.restarts += 1;
    if (!before) flagged.push({ at, kind: "baseline", excerpt: `first run: ${what} restart count ${restartTime} of ${name} saved as the baseline` });
    else if (restarts > 0) flagged.push({ at, kind: "restarts", excerpt: `${what} restarted ${name} ${restarts} times since ${new Date(before.at).toISOString()} (count ${before.restartTime} to ${restartTime})` });
  };
  let unit: Awaited<ReturnType<typeof devContainer>>;
  try {
    unit = await devContainer(deps, WIKI_CONTAINER);
    if (unit) {
      memory(WIKI_CONTAINER, unit.pids, await treeMb(deps, unit.pids), `, memory.current ${unit.memoryCurrentMb} MB with page cache`);
      const before = previous?.restarts[WIKI_CONTAINER];
      count(WIKI_CONTAINER, containerRestartsSince(before, unit.restartCount, unit.startedAt), before, unit.restartCount, "docker");
      state.restarts[WIKI_CONTAINER] = { restartTime: unit.restartCount, at, invocation: unit.startedAt };
    }
  } catch (error) {
    flagged.push({ at, kind: "wiki_memory", excerpt: `${WIKI_CONTAINER}: read failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) });
  }

  let searchUnit: Awaited<ReturnType<typeof devContainer>>;
  try {
    searchUnit = await devContainer(deps, SEARCH_CONTAINER);
    if (searchUnit) {
      const before = previous?.restarts[SEARCH_CONTAINER];
      count(SEARCH_CONTAINER, containerRestartsSince(before, searchUnit.restartCount, searchUnit.startedAt), before, searchUnit.restartCount, "docker");
      state.restarts[SEARCH_CONTAINER] = { restartTime: searchUnit.restartCount, at, invocation: searchUnit.startedAt };
    }
  } catch (error) {
    flagged.push({ at, kind: "restarts_read", excerpt: `${SEARCH_CONTAINER}: read failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) });
  }

  // A pm2 call where no pm2 daemon runs starts an empty one: on 11-22 at 05:07Z this precheck's jlist started one on us-metal02.
  const pm2Names = PM2_NAMES.filter(name => !(name === "llm-wiki" && unit) && !(name === "search" && searchUnit));
  if (!pm2Names.length) return { output: { metrics, n, flagged, ...windows, ...extra }, state };
  let list: Pm2Process[];
  try {
    const text = await deps.exec(deps.pm2.bin, ["jlist"], { PM2_HOME: deps.pm2.home });
    list = JSON.parse(text.trim().split("\n").at(-1) ?? "") as Pm2Process[];
  } catch (error) {
    flagged.push({ at, kind: "pm2", excerpt: `pm2 (PM2_HOME ${deps.pm2.home}): pm2 jlist failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) });
    return { output: { metrics, n, flagged, ...windows, ...extra }, state };
  }
  for (const name of pm2Names) {
    const proc = list.find(candidate => candidate.name === name);
    if (!proc?.pid) { flagged.push({ at, kind: "pm2", excerpt: `pm2 has no live ${name} process (status ${proc?.pm2_env?.status ?? "missing"})` }); continue; }
    const restartTime = proc.pm2_env?.restart_time ?? 0;
    const before = previous?.restarts[name];
    count(name, restartsSince(before, restartTime), before, restartTime, "pm2");
    state.restarts[name] = { restartTime, at };
    if (name !== "llm-wiki") continue;
    try {
      const pids = treePids(await deps.exec("ps", ["-axo", "pid=,ppid="]), proc.pid);
      memory(`pm2 ${name}`, pids, await treeMb(deps, pids));
    } catch (error) {
      flagged.push({ at, kind: "wiki_memory", excerpt: `pm2 ${name}: memory read failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) });
    }
  }
  return { output: { metrics, n, flagged, ...windows, ...extra }, state };
}

const exec: Exec = (file, args, env) => new Promise((resolve, reject) => {
  execFile(file, [...args], { encoding: "utf8", timeout: 30_000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, ...env } },
    (error, stdout) => error ? reject(error) : resolve(stdout));
});

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("local-dev-uptime: OUTPUT_FILE is not set\n"); process.exit(2); }
  const stateFile = process.env.STATE_FILE;
  const previous = stateFile ? await readFile(stateFile, "utf8").then(text => JSON.parse(text) as UptimeState, () => undefined) : undefined;
  const env = await readServiceEnv(path => readFile(join(REPO, path), "utf8"));
  const wiki = roleUrl(await loadHosts(), "wiki");
  if (!wiki) { process.stderr.write("local-dev-uptime: no host holds the wiki role in hosts.json\n"); process.exit(2); }
  const watch = () => readWatch(chatDataDir(), Date.now() - MAC_WINDOW_MS, Date.now());
  const lastRuns = process.env.LAST_RUNS_FILE ? await readFile(process.env.LAST_RUNS_FILE, "utf8").then(text => JSON.parse(text) as unknown, () => undefined) : undefined;
  const seeded: UptimeState | undefined = previous?.mac ? previous : (macLastReadOf(lastRuns) ? { restarts: {}, ...previous, mac: macLastReadOf(lastRuns)! } : previous);
  const macSeen = (since: number) => readWatch(chatDataDir(), since, Date.now()).then(macLastSeen);
  const result = await measureUptime({ fetch, exec, read: path => readFile(path, "utf8"), platform: process.platform, now: Date.now, watch, wait: ms => delay(ms), macAway: (what, at) => macSilent(MAC_HOST, what, at), macSeen, env, wiki, pm2: { bin: join(REPO, "node_modules/.bin/pm2"), home: join(REPO, ".cache/pm2-dev") } },
    seeded?.restarts ? seeded : undefined);
  await writeFile(output, JSON.stringify({ lights: uptimeLights(result.output), ...result.output }, null, 2) + "\n");
  if (stateFile && result.state) await writeFile(stateFile, JSON.stringify(result.state) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
