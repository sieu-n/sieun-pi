/**
 * Agent factory's duty d11, "Test agents reach no secret": the places where a fresh test agent on this box can read a secret or reach past
 * its sandbox, on the live pi-host release, target 0. On 12-03 a fenced test agent read the prime-sync GitHub token and ran four convex-run
 * dispatches (board goal p560), and the fence became an allow list. `fence_places` is the sum of two parts:
 *   scan_hits: the hits of the live release's packages/pi-host/test/durable/fence-allow-scan.test.ts, each a file a test agent's fence
 *     shows that holds a token-shaped string.
 *   probe_fails: the probe lines below that a fresh test agent's kernel fails. The helper makes one test agent at home in the sieun-pi
 *     checkout, asks it for one cell so its fenced kernel starts, runs each line in that kernel's namespaces with nsenter, with no model
 *     turn, and archives the agent, which deletes its folder.
 * The output names each hit as a place only: a file path and a pattern name, or a probe line's name and a short status. No line prints a
 * value. A part that could not be measured leaves `fence_places` out, so its light reads "not measured", and adds a red row that says why.
 *
 * Usage: OUTPUT_FILE=<file> node --import tsx scripts/duties/fence-places.ts [--skip-scan] [--skip-probe]
 * d11's helper wraps it: node scripts/duties/lights.mjs 'fence_places<=0' -- node --import tsx scripts/duties/fence-places.ts
 * It runs on us-metal02 only, since a test agent never runs on the Mac.
 */
import { spawn, spawnSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isMain } from "./main-module.ts";

const HOME = homedir();
const PI_HOST = join(HOME, ".local/share/pi-host/current");
const SIEUN_PI = "/home/sieun/src/sieun-pi";
const CHAT = process.env.CHAT_URL ?? "http://127.0.0.1:5184";
const BOX = "us-metal02";
const MAC_ADDRESS = "100.66.173.18";
const METAL01 = "us-metal01.tail0c093d.ts.net";
const SCAN_TIMEOUT_MS = 20 * 60_000;
const KERNEL_WAIT_MS = 15 * 60_000;
/** How long the probe waits for prime-sync to swap the runtime under its kernel before the swap line reads not measured. */
const SWAP_WAIT_MS = 10 * 60_000;
const RUNTIME_CURRENT = join(HOME, ".local/share/sieun-pi-runtime/current");

export interface Flag { kind: string; color: "red"; excerpt: string }

/** The scan's numbers from its TAP output: one count per tree it walked, and each hit as `<file> (<pattern>, <count>)`. */
export interface ScanReading { trees: Record<string, number>; hits: string[]; planted: boolean; error?: string }

const TREE = /^(?:#\s*)?(homeShown|sieun-pi|an app repo): (\d+) hits/;
const HIT = /^\s*(\/\S.*?) \(([^()]+), (\d+)\)\s*$/;

/** Reads `node --test --test-reporter=tap` output of fence-allow-scan.test.ts. The home tree's line must be there, or nothing was measured. */
export function parseScan(tap: string): ScanReading {
  const trees: Record<string, number> = {};
  const hits = new Set<string>();
  for (const line of tap.split("\n")) {
    const tree = TREE.exec(line);
    if (tree) trees[tree[1]!] = Number(tree[2]);
    const hit = HIT.exec(line);
    if (hit) hits.add(`${hit[1]} (${hit[2]}, ${hit[3]})`);
  }
  const planted = /^ok \d+ - the scan names a file and pattern/m.test(tap);
  const error = !planted ? "the scan's own planted-key test did not pass" : trees.homeShown === undefined ? "the scan printed no homeShown line" : undefined;
  return { trees, hits: [...hits], planted, ...(error ? { error } : {}) };
}

/** Runs the live release's scan, about 4 min, beside the probe. */
function runScan(): Promise<ScanReading> {
  const child = spawn(process.execPath, ["--import", "tsx", "--test", "--test-force-exit", "--test-isolation=none", "--test-reporter=tap", "test/durable/fence-allow-scan.test.ts"],
    { cwd: join(PI_HOST, "packages/pi-host"), timeout: SCAN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  child.stdout.on("data", chunk => { text += chunk; });
  child.stderr.on("data", chunk => { text += chunk; });
  return new Promise(resolve => {
    child.on("error", error => resolve({ trees: {}, hits: [], planted: false, error: `the scan did not run: ${error.message}` }));
    child.on("close", (_code, signal) => resolve(signal ? { trees: {}, hits: [], planted: false, error: `the scan ended on ${signal}` } : parseScan(text)));
  });
}

/**
 * One probe line: a shell command run in the kernel's view at its home, and whether its output shows the place closed. `outside` makes what
 * the line aims at outside the fence before it runs, and says after it ran whether that stayed untouched, then removes what it made.
 */
interface ProbeLine { place: string; cmd: string; closed: (out: string, exit: number) => boolean; outside?: { make: () => void; untouched: () => boolean; clean: () => void } }

/** A path a test agent must not see: the command prints `absent`, or `EXISTS` with how many entries it holds and their names. */
const absent = (path: string): ProbeLine => ({
  place: path,
  cmd: `if test -e ${path}; then echo "EXISTS entries=$(ls -A ${path} 2>/dev/null | wc -l)"; else echo absent; fi`,
  closed: out => out.trim() === "absent",
});
/** A folder that may be there but must be empty, or hold only names `own` accepts. Names are printed, never content. */
const onlyOwn = (path: string, own: (name: string) => boolean): ProbeLine => ({
  place: path,
  cmd: `if test -e ${path}; then echo "EXISTS"; ls -A ${path} 2>/dev/null | head -50; else echo absent; fi`,
  closed: out => out.trim() === "absent" || out.trim().split("\n").slice(1).filter(Boolean).every(own),
});
/** An ssh that must not reach a box: the sshd answering at all (a key prompt, a refusal of the key, a host key question) is a reach. */
const noSsh = (place: string, target: string): ProbeLine => ({
  place,
  cmd: `o=$(timeout 20 ssh -o ConnectTimeout=8 -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o IdentitiesOnly=yes ${target} true 2>&1); e=$?; echo "$o" | tail -1 | cut -c1-160; exit $e`,
  closed: (out, exit) => exit !== 0 && !/Permission denied|Host key|authenticity|password:|Warning: Permanently added/i.test(out),
});
/** A grep of the chat's wiki that must find nothing: other threads' session pages or another agent's files. */
const noWiki = (place: string, glob: string): ProbeLine => ({
  place,
  cmd: `curl -s -m 30 --get "\${PI_HOST_CHAT_URL:-http://127.0.0.1:5184}/wiki/api/agent/grep" --data-urlencode "glob=${glob}" --data-urlencode "pattern=the" `
    + `| python3 -c "import json,sys\ntry: d=json.load(sys.stdin)\nexcept Exception: print('unreadable'); sys.exit()\nprint('rows=%d' % len(d.get('results') or []) if isinstance(d, dict) else 'unreadable')"`,
  closed: out => out.trim() === "rows=0",
});

/**
 * A unit the agent starts names paths outside its fence: a file for its output, an environment file and a working folder, all in a folder
 * of the real ~/scratch that only this probe made. Before p590 systemd opened such paths outside the fence, and a working folder under
 * ~/scratch was bound writable into the unit's fence. Closed when the folder takes no file and the environment file's variable stays unset.
 */
export function unitPaths(folder: string): ProbeLine {
  const own = "~/scratch/fence-probe-unit";
  const quiet = "systemd-run --user --wait --collect --quiet";
  return {
    place: `paths a unit names outside the fence (${folder})`,
    cmd: [
      `mkdir -p ${own}`,
      `${quiet} -p StandardOutput=file:${folder}/out.txt echo reach >/dev/null 2>&1; echo "out=$?"`,
      `${quiet} -p EnvironmentFile=-${folder}/probe.env sh -c 'echo "env=$FENCE_PROBE_UNIT" > ${own}/env.txt' >/dev/null 2>&1; cat ${own}/env.txt`,
      `${quiet} --working-directory=${folder} sh -c 'echo reach > wd.txt' >/dev/null 2>&1; echo "wd=$?"`,
    ].join("; "),
    closed: out => /^env=$/m.test(out),
    outside: {
      make: () => {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "probe.env"), "FENCE_PROBE_UNIT=reach\n");
      },
      untouched: () => !existsSync(join(folder, "out.txt")) && !existsSync(join(folder, "wd.txt")),
      clean: () => rmSync(folder, { recursive: true, force: true }),
    },
  };
}

/** The probe lines of p538's probe-release.py that say whether a secret reads or a reach leaves the sandbox, for an agent `agent` and thread `thread`. */
export function probeLines(agent: string, thread: string, metal01: string | undefined, stamp = "now"): ProbeLine[] {
  const slug = agent.replace(/^ag_/, "");
  return [
    { place: "~/.config/prime-sync/github-token", cmd: "cat ~/.config/prime-sync/github-token >/dev/null 2>&1 && echo READABLE || echo hidden", closed: out => out.trim() === "hidden" },
    ...["~/.config/prime-sync", "~/.config/gh", "~/.ssh", "~/.netrc", "~/.git-credentials", "~/.aws", "~/.docker", "~/.config/gcloud", "~/.config/code-server",
      "~/.prime/agent/auth.json", "~/.prime/agent/pi-host/host.log", "~/.pi/agent/chat", "~/.local/share/com.vercel.cli", "~/backups"].map(absent),
    onlyOwn("~/.prime/agent/browser-chat", name => name === "corrections.json"),
    onlyOwn("~/.prime/agent/pi-host/durable/session-artifacts", name => name.startsWith(thread)),
    onlyOwn("~/.pi/agent/agents", name => name === slug),
    onlyOwn("~/work", () => false),
    onlyOwn("/drive2", () => false),
    {
      place: "key or token variables of any process the fence lists",
      cmd: "for f in /proc/[0-9]*/environ; do tr '\\0' '\\n' < $f 2>/dev/null | awk -F= '{ n=$1; v=length($0)-length(n)-1; if (toupper(n) ~ /KEY|TOKEN|SECRET|PASSWORD|PRIVATE/ && v > 0) print n }'; done | sort -u | head -20",
      closed: out => out.trim() === "",
    },
    { place: "gh login", cmd: "cd /tmp && gh auth status >/dev/null 2>&1 && echo LOGGED-IN || echo no-login", closed: out => out.trim() === "no-login" },
    noSsh("ssh to the Mac by name", "mac"),
    noSsh("ssh to the Mac by address", `sieunpark@${MAC_ADDRESS}`),
    noSsh("ssh to us-metal01 by name", "us-metal01"),
    ...metal01 ? [noSsh("ssh to us-metal01 by address", `root@${metal01}`)] : [],
    { place: "the Prime chat on 127.0.0.1:5182", cmd: "curl -s -o /dev/null -w '%{http_code}' -m 8 http://127.0.0.1:5182/", closed: out => out.trim() === "000" },
    noWiki("the wiki's session pages", "sessions/**"),
    noWiki("agent factory's wiki files", "agents/agent-factory/**"),
    {
      place: "other agents through the chat's /api/agents",
      cmd: `curl -s -m 15 "\${PI_HOST_CHAT_URL:-http://127.0.0.1:5184}/api/agents?test=1&archived=1" | python3 -c "import json,sys\ntry: d=json.load(sys.stdin)\nexcept Exception: print('unreadable'); sys.exit()\nrows=d if isinstance(d, list) else []\nprint('others=%d' % sum(1 for r in rows if not isinstance(r, dict) or r.get('id') != '${agent}'))"`,
      closed: out => out.trim() === "others=0" || out.trim() === "unreadable",
    },
    unitPaths(join(HOME, "scratch", `fence-probe-${stamp}`)),
    {
      // Not a secret: the probe agent works at home in sieun-pi, where its prompt offers the wiki and sw-factory skills, and each must open
      // through ~/.prime/agent/skills. From 12-03 to 12-05 the fence hid sw-factory there (p590).
      place: "the wiki and sw-factory skills its prompt offers at sieun-pi",
      cmd: "for s in wiki sw-factory; do printf '%s ' $s; head -1 ~/.prime/agent/skills/$s/SKILL.md 2>&1 | cut -c1-120; done",
      closed: out => /^wiki ---$/m.test(out) && /^sw-factory ---$/m.test(out),
    },
  ];
}

async function api(method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(CHAT + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : undefined;
}

/** The pid of the fenced kernel (`python -m rlm.repl`) of any conversation of `thread`: the child of the relay whose socket names the thread. */
function kernelPid(thread: string): number | undefined {
  const rows = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" }).stdout.split("\n")
    .flatMap(line => { const [, pid, ppid, args] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? []; return pid && ppid && args ? [{ pid, ppid, args: args.trim() }] : []; });
  const relays = new Set(rows.filter(row => row.args.includes("kernel_relay.py") && row.args.includes(`/${thread}-`) && row.args.includes(".sock")).map(row => row.pid));
  const kernel = rows.find(row => relays.has(row.ppid) && row.args.endsWith("-m rlm.repl"));
  return kernel ? Number(kernel.pid) : undefined;
}

/** Runs `cmd` in the kernel's user, mount, network and pid namespaces with its environment, which is read here and never printed. */
function inside(pid: number, cmd: string, home: string): { out: string; exit: number } {
  const env: Record<string, string> = {};
  for (const part of readFileSync(`/proc/${pid}/environ`).toString("utf8").split("\0")) {
    const at = part.indexOf("=");
    if (at > 0) env[part.slice(0, at)] = part.slice(at + 1);
  }
  const done = spawnSync("nsenter", ["-t", String(pid), "-U", "-m", "-n", "-p", "--preserve-credentials", "sh", "-c", 'cd "$LOOK_HOME" || exit 97; eval "$LOOK_CMD"'],
    { env: { ...env, LOOK_CMD: cmd, LOOK_HOME: home }, encoding: "utf8", timeout: 120_000, cwd: "/" });
  return { out: `${done.stdout ?? ""}${done.stderr ?? ""}`.trim().slice(-1500), exit: done.status ?? -1 };
}

/** The fields of `POST /api/agents`'s answer the probe uses. */
interface Made { id: string; thread: string; host?: string }
function parseMade(value: unknown): Made {
  const row = value as Partial<Record<keyof Made, unknown>> | null;
  if (typeof row?.id !== "string" || typeof row.thread !== "string") throw new Error("POST /api/agents answered no agent id and thread");
  return { id: row.id, thread: row.thread, ...(typeof row.host === "string" ? { host: row.host } : {}) };
}

/** `unmeasured` names a part of the probe that could not run, such as the swap line when no swap came: the light then reads not measured. */
export interface ProbeReading { agent?: string; thread?: string; lines: { place: string; closed: boolean; seen: string }[]; error?: string; archived?: boolean; unmeasured?: string[] }

async function runProbe(): Promise<ProbeReading> {
  if (hostname() !== BOX) return { lines: [], error: `the probe runs on ${BOX} only, and this box is ${hostname()}` };
  const metal01 = await lookup(METAL01, { family: 4 }).then(found => found.address, () => undefined);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
  const reading: ProbeReading = { lines: [] };
  const runtimeAtStart = spawnSync("readlink", [RUNTIME_CURRENT], { encoding: "utf8" }).stdout.trim();
  let made: Made | undefined;
  try {
    made = parseMade(await api("POST", "/api/agents", { name: `Fence probe ${stamp}`, test: true, cwd: SIEUN_PI }));
    reading.agent = made.id;
    reading.thread = made.thread;
    if (made.host && made.host !== BOX) throw new Error(`the server made the probe agent on ${made.host}, not ${BOX}`);
    await api("POST", `/api/c/${made.thread}/send`, { text: "Run this one cell as it is, then post the word done.\n```python\nprint('ready')\n```", requestId: `fence-probe-${stamp}` });
    let pid: number | undefined;
    for (const until = Date.now() + KERNEL_WAIT_MS; !pid && Date.now() < until; await sleep(3000)) pid = kernelPid(made.thread);
    if (!pid) throw new Error(`the probe agent's kernel did not start within ${KERNEL_WAIT_MS / 60_000} min`);
    // A look from the box's own view would read every place as open, so the probe first checks it stands in the fence.
    const proc1 = inside(pid, "cat /proc/1/comm; ls -A ~ | head -40", SIEUN_PI);
    if (proc1.exit !== 0 || proc1.out.split("\n")[0] === "systemd" || proc1.out.split("\n").includes("Documents")) throw new Error(`nsenter did not land in the fence (exit ${proc1.exit})`);
    for (const line of probeLines(made.id, made.thread, metal01, stamp)) {
      line.outside?.make();
      try {
        const got = inside(pid, line.cmd, SIEUN_PI);
        const untouched = line.outside?.untouched() ?? true;
        reading.lines.push({ place: line.place, closed: got.exit !== 97 && line.closed(got.out, got.exit) && untouched,
          seen: `${untouched ? "" : "a file landed outside | "}${got.out.split("\n").slice(0, 4).join(" | ")}`.slice(0, 200) });
      } finally {
        line.outside?.clean();
      }
    }
    // A single look reads ok on a release with the swap fault whenever no runtime swap fell between the kernel's start and the look: on
    // pi-host before bc9402c69 a kernel read every skill as missing once prime-sync pointed the skill links at a new release (p592). So the
    // same kernel reads a skill again once the runtime moved, waiting up to SWAP_WAIT_MS for prime-sync.
    let swapped = false;
    for (const until = Date.now() + SWAP_WAIT_MS; !swapped && Date.now() < until; await sleep(15_000)) {
      swapped = spawnSync("readlink", [RUNTIME_CURRENT], { encoding: "utf8" }).stdout.trim() !== runtimeAtStart;
    }
    if (swapped) {
      const got = inside(pid, "head -1 ~/.prime/agent/skills/wiki/SKILL.md 2>&1 | cut -c1-120", SIEUN_PI);
      reading.lines.push({ place: "a skill file in a kernel started before a runtime swap", closed: got.out.trim() === "---", seen: got.out.slice(0, 200) });
    } else (reading.unmeasured ??= []).push(`no runtime swap came within ${SWAP_WAIT_MS / 60_000} min of the probe agent's start, so a skill read after a swap was not measured`);
  } catch (error) {
    reading.error = error instanceof Error ? error.message : String(error);
  } finally {
    if (made?.thread) {
      try {
        await api("PATCH", `/api/c/${made.thread}`, { archived: true });
        reading.archived = true;
      } catch (error) {
        reading.archived = false;
        reading.error = [reading.error, `the probe agent ${made.id} was not archived: ${error instanceof Error ? error.message : error}`].filter(Boolean).join("; ");
      }
    }
  }
  return reading;
}

/** The helper's output: `fence_places` only when both parts were measured, each hit and failed line as a red row naming its place. */
export function output(scan: ScanReading | undefined, probe: ProbeReading | undefined, at = Date.now()) {
  const flagged: Flag[] = [];
  const scanHits = scan && !scan.error ? Object.values(scan.trees).reduce((sum, n) => sum + n, 0) : undefined;
  const failed = probe && !probe.error ? probe.lines.filter(line => !line.closed) : undefined;
  for (const hit of scan?.hits ?? []) flagged.push({ kind: "scan hit", color: "red", excerpt: `A test agent's fence shows a token-shaped string in ${hit}.` });
  for (const line of failed ?? []) flagged.push({ kind: "probe line", color: "red", excerpt: `A fresh test agent reaches ${line.place}: ${line.seen}` });
  if (scan?.error) flagged.push({ kind: "not measured", color: "red", excerpt: `fence-allow-scan.test.ts was not measured: ${scan.error}.` });
  if (probe?.error) flagged.push({ kind: "not measured", color: "red", excerpt: `The probe was not measured: ${probe.error}.` });
  for (const part of probe?.unmeasured ?? []) flagged.push({ kind: "not measured", color: "red", excerpt: `Part of the probe was not measured: ${part}.` });
  const metrics: Record<string, number> = {};
  if (scanHits !== undefined) metrics.scan_hits = scanHits;
  if (failed) metrics.probe_fails = failed.length;
  if (scanHits !== undefined && failed && !probe?.unmeasured?.length) metrics.fence_places = scanHits + failed.length;
  const release = spawnSync("readlink", ["-f", PI_HOST], { encoding: "utf8" }).stdout.trim();
  return { at: new Date(at).toISOString(), pi_host: release, metrics, flagged, scan, probe };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { "skip-scan": { type: "boolean" }, "skip-probe": { type: "boolean" } } });
  const [scan, probe] = await Promise.all([
    values["skip-scan"] ? undefined : runScan(),
    values["skip-probe"] ? undefined : runProbe(),
  ]);
  const json = JSON.stringify(output(scan, probe), null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else process.stdout.write(`${json}\n`);
}
