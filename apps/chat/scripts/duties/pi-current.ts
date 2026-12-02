/**
 * Duty helper: pi-host runs the newest upstream Pi, and its vendored Prime harness matches the Prime release the daemon runs (owner,
 * #sw-factory-build p245, 11-26, msg mwwkxdqq, answering "I'd add a weekly duty that tries the newest Pi on a test host and bumps the pin when
 * our tests pass. Sound right?": "yeah weekly duty sound good.").
 *
 * It reads each @earendil-works/* dependency that packages/pi-host/package.json pins on origin/main, asks npm for the package's latest and its
 * published versions (`npm view <pkg> version versions --json`), and counts the stable releases after the pin up to latest: on 11-26 every
 * package was pinned at 1.4.0 with 1.5.0, 1.5.1, 1.5.2, 1.6.0 and 1.6.1 published, 5 releases behind. The headline is the count of the package
 * furthest behind, since the five packages publish together.
 *
 * Vendored Prime is behind when `node scripts/vendor-prime-harness.mjs --check` exits non-zero in the checkout: that script, which
 * packages/pi-host test/durable/prime-harness.test.ts also runs, compares vendor/prime-harness.ts and its fixture with what the commit of the
 * daemon's Prime release gives.
 *
 * pi-host stalls (p494): a stall is a time of 60 s or more in which pi-host on this box answered nothing. The helper reads them from the last 7
 * days of `journalctl --user -u pi-host.service` and pi-host's host.log, in four ways: a kill that no stop asked for, timed from host.log's last
 * line before it (12-01 11:50:41Z to 12:03:46Z, when earlyoom killed a held loop); a stop that took 60 s or more (TimeoutStopSec is 60); a
 * held-loop group, the `loop held <n> s since <time>Z` lines of held-loop.ts; and a `loop stall <ms> ms` line of loop-stall.ts. A stall whose
 * time overlaps a NAMED_STALLS entry has a named cause and does not count. A run that cannot read the journal or host.log reads not measured.
 *
 * The duty's definition is pi-current.duty.json beside this file: its name, text and helper line. From apps/chat, this sets the live duty to it:
 *   curl -sS -H 'content-type: application/json' -d "{\"action\":\"set\",\"duty\":$(cat scripts/duties/pi-current.duty.json)}" http://127.0.0.1:5184/api/agents/ag_agent-factory/duties
 * Usage: OUTPUT_FILE=<file> node --import tsx scripts/duties/pi-current.ts [--repo /home/sieun/src/sieun-pi] [--host-log <pi-host's host.log>]
 * Without OUTPUT_FILE the result prints to stdout.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { isMain } from "./main-module.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import { light } from "./light.ts";

export const SCOPE = "@earendil-works/";
const PACKAGE_JSON = "packages/pi-host/package.json";

export interface PiPackage { name: string; pinned: string; latest: string; versions: string[] }
export interface PrimeCheck { behind: boolean; line: string }
export interface Flag { kind: string; sig: string; excerpt: string }

/** A time of `seconds` from `from` in which pi-host answered nothing, and how the logs show it. */
export interface Stall { from: number; seconds: number; how: string }
/** A stall window whose cause is known and fixed, so a stall inside it does not count. */
export interface NamedCause { from: string; to: string; cause: string }

/** The stall length that counts. */
export const STALL_S = 60;
/** The days of logs a run reads; the duty runs weekly. */
export const STALL_DAYS = 7;

export const NAMED_STALLS: readonly NamedCause[] = [
  { from: "2026-12-01T11:50:00Z", to: "2026-12-01T12:04:00Z", cause: "nodejs/node#67363: Node 26 fetch over HTTP/2 spun on an aborted upload; sieun-pi 361a388b6 sends every fetch over HTTP/1.1 (p494)" },
  { from: "2026-12-01T15:46:00Z", to: "2026-12-01T15:48:00Z", cause: "the shutdown stopped running jobs' systemd-run units and passed the 60 s stop timeout; fixed by sieun-pi 5d8127da1 (p502)" },
];

const at = (iso: string): number => Date.parse(iso);

/** The stalls of 60 s or more in a `journalctl -o short-iso-precise` read of pi-host.service and host.log's text, from `since` on, merged where they overlap. */
export function stalls(journal: string, hostLog: string, since: number): Stall[] {
  const found: Stall[] = [];
  const add = (from: number, seconds: number, how: string): void => { if (seconds >= STALL_S && from + seconds * 1000 >= since) found.push({ from, seconds, how }); };
  const times: number[] = [];
  const held = new Map<number, number>();
  for (const line of hostLog.split("\n")) {
    const t = at(line.slice(0, 24));
    if (!Number.isFinite(t) || t < since - 86_400_000) continue;
    times.push(t);
    const stall = / pi-host loop stall (\d+) ms from /.exec(line);
    if (stall) add(t - Number(stall[1]), Number(stall[1]) / 1000, "loop stall line");
    const hold = / pi-host loop held (\d+) s since (\d\d:\d\d:\d\d\.\d+)Z/.exec(line);
    if (hold) {
      let start = at(`${line.slice(0, 10)}T${hold[2]}Z`);
      if (start > t) start -= 86_400_000;
      held.set(start, Math.max(held.get(start) ?? 0, Number(hold[1])));
    }
  }
  for (const [start, seconds] of held) add(start, seconds, "loop held lines");
  let stopping: number | undefined;
  for (const line of journal.split("\n")) {
    const t = at(line.split(" ")[0] ?? "");
    if (!Number.isFinite(t)) continue;
    if (/ Stopping pi-host\.service/.test(line)) stopping = t;
    else if (/ (Stopped|Started) pi-host\.service/.test(line)) {
      if (stopping !== undefined) add(stopping, (t - stopping) / 1000, "slow stop");
      stopping = undefined;
    } else if (/pi-host\.service: Main process exited, code=killed/.test(line) && stopping === undefined) {
      const last = times.filter(time => time < t).at(-1);
      if (last !== undefined) add(last, (t - last) / 1000, "kill no stop asked for, timed from host.log's last line");
    }
  }
  found.sort((a, b) => a.from - b.from);
  const merged: Stall[] = [];
  for (const one of found) {
    const prev = merged.at(-1);
    if (prev && one.from <= prev.from + prev.seconds * 1000) {
      prev.seconds = Math.max(prev.seconds, (one.from + one.seconds * 1000 - prev.from) / 1000);
      if (!prev.how.includes(one.how)) prev.how += `, ${one.how}`;
    } else merged.push({ ...one });
  }
  return merged;
}

/** The named cause of a stall: the first NAMED_STALLS window it overlaps. */
export const namedCause = (stall: Stall, named: readonly NamedCause[] = NAMED_STALLS): string | undefined =>
  named.find(one => stall.from <= at(one.to) && stall.from + stall.seconds * 1000 >= at(one.from))?.cause;

/** The pinned version of each @earendil-works/* dependency in a package.json, with a leading ^, ~ or = dropped. */
export function pins(packageJson: string): Record<string, string> {
  const json = JSON.parse(packageJson) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  const all = { ...json.devDependencies, ...json.dependencies };
  return Object.fromEntries(Object.entries(all).filter(([name]) => name.startsWith(SCOPE)).map(([name, range]) => [name, range.replace(/^[\^~=]/, "")]));
}

const parts = (version: string): number[] => version.split(".").map(Number);
function compare(a: string, b: string): number {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** The stable versions published after `pinned`, up to and with `latest`, oldest first. A prerelease such as 1.6.0-rc.1 is left out. */
export function newer(pkg: PiPackage): string[] {
  return pkg.versions.filter(v => /^\d+\.\d+\.\d+$/.test(v) && compare(v, pkg.pinned) > 0 && compare(v, pkg.latest) <= 0).sort(compare);
}

/**
 * The helper's output for the pinned packages and the vendored Prime check; `n` is the count of pinned packages it read. The lights are the
 * releases behind for the package furthest behind (the headline), the packages behind, vendored Prime and the stalls in `found` with no
 * named cause, each green at 0; `found` undefined, from a run that could not read the logs, reads not measured.
 */
export function piCurrent(packages: readonly PiPackage[], prime: PrimeCheck, found?: readonly Stall[]): { lights: Light[]; n: number; metrics: Record<string, number>; flagged: Flag[] } {
  const flagged: Flag[] = [];
  const unnamed = found?.filter(stall => !namedCause(stall));
  for (const stall of unnamed ?? []) {
    const from = new Date(stall.from).toISOString();
    flagged.push({ kind: "pihost_stall", sig: `stall@${from}`, excerpt: `pi-host answered nothing for ${Math.round(stall.seconds)} s from ${from} (${stall.how}), with no named cause in NAMED_STALLS` });
  }
  let most = 0;
  let behind = 0;
  for (const pkg of packages) {
    const releases = newer(pkg);
    if (!releases.length) continue;
    behind += 1;
    most = Math.max(most, releases.length);
    flagged.push({
      kind: "pi_behind", sig: `${pkg.name}@${pkg.latest}`,
      excerpt: `${pkg.name} is pinned at ${pkg.pinned} in ${PACKAGE_JSON}, ${releases.length} release${releases.length === 1 ? "" : "s"} behind npm latest ${pkg.latest} (${releases.join(", ")})`,
    });
  }
  if (prime.behind) {
    const sha = /[0-9a-f]{40}/.exec(prime.line)?.[0] ?? "unknown";
    flagged.push({ kind: "prime_vendor_behind", sig: `prime@${sha}`, excerpt: `vendored Prime is behind the daemon's Prime release: ${prime.line}` });
  }
  return {
    lights: [
      light("Pi releases behind", most, "<=", 0, "", packages.length),
      light("Pi packages behind", behind, "<=", 0, "", packages.length),
      light("vendored Prime behind", prime.behind ? 1 : 0, "<=", 0),
      light(`pi-host stalls over ${STALL_S} s, no named cause, ${STALL_DAYS} days`, unnamed?.length, "<=", 0),
    ],
    n: packages.length,
    metrics: {
      pi_releases_behind: most, packages_behind: behind, prime_vendor_behind: prime.behind ? 1 : 0, packages_checked: packages.length,
      ...(unnamed ? { pihost_stalls_unnamed: unnamed.length, pihost_stalls_named: found!.length - unnamed.length } : {}),
    },
    flagged,
  };
}

/** The package's latest version and every version npm has published. */
function npmView(name: string): { latest: string; versions: string[] } {
  const out = JSON.parse(execFileSync("npm", ["view", name, "version", "versions", "--json"], { encoding: "utf8" })) as { version: string; versions: string[] | string };
  return { latest: out.version, versions: Array.isArray(out.versions) ? out.versions : [out.versions] };
}

/** `scripts/vendor-prime-harness.mjs --check` in the checkout: behind when it exits non-zero, with the line it printed. */
function primeCheck(repo: string): PrimeCheck {
  const run = spawnSync("node", [join(repo, "scripts/vendor-prime-harness.mjs"), "--check"], { cwd: repo, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });
  const line = `${run.stderr ?? ""}${run.stdout ?? ""}`.trim().split("\n").filter(Boolean).at(-1) ?? `exit ${run.status}`;
  return { behind: run.status !== 0, line };
}

/** The last STALL_DAYS days of stalls on this box; undefined when the journal or host.log cannot be read. */
function readStalls(hostLog: string): Stall[] | undefined {
  const since = Date.now() - STALL_DAYS * 86_400_000;
  const run = spawnSync("journalctl", ["--user", "-u", "pi-host.service", "--since", new Date(since).toISOString().replace("T", " ").slice(0, 19), "--utc", "-o", "short-iso-precise", "--no-pager", "-q"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, TZ: "UTC" } });
  if (run.status !== 0) return undefined;
  try {
    return stalls(run.stdout, readFileSync(hostLog, "utf8"), since);
  } catch {
    return undefined;
  }
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { repo: { type: "string" }, "host-log": { type: "string" } } });
  const repo = values.repo ?? process.env.SIEUN_PI_REPO ?? join(process.env.HOME ?? "", "src/sieun-pi");
  // prime-sync fetches origin/main in the checkout each minute.
  const pinned = pins(execFileSync("git", ["-C", repo, "show", `origin/main:${PACKAGE_JSON}`], { encoding: "utf8" }));
  const packages = Object.entries(pinned).map(([name, version]) => ({ name, pinned: version, ...npmView(name) }));
  const json = JSON.stringify(piCurrent(packages, primeCheck(repo), readStalls(values["host-log"] ?? join(process.env.HOME ?? "", ".prime/agent/pi-host/host.log"))), null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else console.log(json);
}
