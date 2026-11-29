/**
 * What a box runs, as About reads it: the script in about-listing-script.ts prints one record per line on the box, `readAll` brings the whole output back
 * through the box's `check` op, and `parseListing` turns it into the box's runners (units, launchd agents, containers, jobs), releases,
 * tools and repo folders. server/about-catalog.ts names each runner and groups it.
 */
import type { PartState } from "../web/src/lib/api/types.ts";

/** Runs a shell command on a box and returns the tail of its output, as the agent relay's `check` op and legacy wakes.ts `runCheck` do. */
export type BoxCheck = (command: string, timeoutMs: number) => Promise<{ ok: boolean; output: string }>;

export { LISTING_SCRIPT } from "./about-listing-script.ts";

/**
 * `check` returns the last 1,500 characters of a command's output (legacy wakes.ts CHECK_TAIL), and a page is 1,400 bytes of ASCII, so a
 * page always fits. The listing was 14,549 bytes on us-metal02 and 5,185 on the Mac on 11-29.
 */
const PAGE_BYTES = 1_400;

/**
 * The whole output of `script` on a box whose `check` returns only a tail: the first call runs the script into a file there and prints the
 * file's size, each next call prints one page of it, and the last one removes the file. `tag` keeps two readers' files apart.
 */
export async function readAll(check: BoxCheck, script: string, timeoutMs: number, tag = `${process.pid}`): Promise<string> {
  const file = `"\${TMPDIR:-/tmp}/about-listing.${tag}"`;
  const sized = await check(`{\n${script}\n} 2>/dev/null | LC_ALL=C tr -cd '\\11\\12\\40-\\176' > ${file}; wc -c < ${file}`, timeoutMs);
  const size = Number(sized.output.trim());
  if (!Number.isInteger(size)) throw new Error(`the listing printed no size: ${sized.output.trim().slice(0, 300) || "(no output)"}`);
  let text = "";
  for (let at = 0; at < size; at += PAGE_BYTES) text += (await check(`tail -c +${at + 1} ${file} | head -c ${PAGE_BYTES}`, timeoutMs)).output;
  await check(`rm -f ${file}`, timeoutMs);
  if (text.length !== size) throw new Error(`the listing came back as ${text.length} of ${size} bytes`);
  return text;
}

/** A `check` that answers `readAll` with `output` as a box would: the size, then each page. The fixture and the tests read through it. */
export function listingCheck(output: string): BoxCheck {
  return async command => {
    const page = /^tail -c \+(\d+) .* head -c (\d+)$/.exec(command);
    if (page) return { ok: true, output: output.slice(Number(page[1]) - 1, Number(page[1]) - 1 + Number(page[2])) };
    return { ok: true, output: command.startsWith("rm -f") ? "" : `${output.length}\n` };
  };
}

/** A release folder or stamp under ~/.local/share: its name, and the commit and time its release.json gives. */
export interface Release { name: string; sha: string | null; at: number | null }

/** One thing a box runs or would run: a systemd unit set, a launchd agent, a container, a Komodo job or an app. */
export interface Runner {
  /** The unit name without its suffix, the launchd label, `<stack>/<service>` of a container, `job/<name>` or `app/<name>`. */
  id: string;
  state: PartState;
  since: number | null;
  lastRun: { at: number | null; ok: boolean } | null;
  wrong: string | null;
  /** What the box says the runner is: a unit's Description or a container's image. */
  about: string;
}

export interface BoxListing {
  runners: Runner[];
  releases: Record<string, Release>;
  /** `node`, `python`, `uv`, `tailscale` and `meilisearch`, each with the version the box printed. */
  tools: Record<string, string>;
  /** The @earendil-works/pi-* version pi-host loads. */
  pi: string | null;
  /** The Prime release vendor/prime-harness.ts was copied from, and that release's commit. */
  primeVendored: { version: string; sha: string } | null;
  /** The version `prime-agent status --json` reports for the default daemon. */
  primeDaemon: string | null;
  /** The repo's folders at origin/main, when the box has a checkout. */
  folders: string[];
}

const stamp = (value: string | undefined): number | null => {
  const seconds = /^@(\d+)/.exec(value ?? "")?.[1];
  return seconds ? Number(seconds) * 1000 : null;
};

const isoStamp = (value: string | undefined): number | null => {
  const at = Date.parse(value ?? "");
  return Number.isFinite(at) && at > 0 ? at : null;
};

function release(link: string, json: string): Release {
  const name = link.split("/").pop() ?? "";
  let stamped: Record<string, unknown> = {};
  try { stamped = JSON.parse(json) as typeof stamped; } catch { /* a folder without release.json keeps the sha in its name */ }
  const named = /^(?:release-)?([0-9a-f]{7,40})$/.exec(name)?.[1] ?? null;
  const sha = typeof stamped.sha === "string" ? stamped.sha : typeof stamped.commit === "string" ? stamped.commit : named;
  // Each installer names its stamp's time its own way.
  const at = [stamped.builtAt, stamped.installedAt, stamped.installed_at].find((value): value is string => typeof value === "string");
  return { name: name || (sha ?? "").slice(0, 12), sha, at: isoStamp(at) };
}

type Unit = Record<string, string>;

/** One runner per unit name: a timer or socket folds into the service it starts, so `sieun-pi-chat.socket` and `.service` are one runner. */
function unitRunners(units: Unit[]): Runner[] {
  const sets = new Map<string, { service?: Unit; timer?: Unit; socket?: Unit }>();
  for (const unit of units) {
    const [, name, kind] = /^(.*)\.(service|timer|socket)$/.exec(unit.Id ?? "") ?? [];
    if (!name) continue;
    sets.set(name, { ...sets.get(name), [kind as "service" | "timer" | "socket"]: unit });
  }
  return [...sets].map(([id, { service, timer, socket }]): Runner => {
    const about = (service ?? timer ?? socket)!.Description ?? "";
    const failed = service?.ActiveState === "failed" || (service !== undefined && service.Result !== undefined && service.Result !== "success");
    if (timer) {
      if (timer.ActiveState !== "active") return { id, state: "off", since: null, lastRun: null, wrong: null, about };
      const at = stamp(service?.ExecMainExitTimestamp) ?? stamp(timer.LastTriggerUSec);
      return { id, state: "waiting", since: null, lastRun: at === null ? null : { at, ok: !failed }, wrong: failed ? "Last run failed" : null, about };
    }
    const main = service ?? socket!;
    if (main.ActiveState === "active" || main.ActiveState === "activating" || main.ActiveState === "reloading") {
      return { id, state: "up", since: stamp(main.ExecMainStartTimestamp) ?? stamp(main.ActiveEnterTimestamp), lastRun: null, wrong: null, about };
    }
    if (!failed && main.UnitFileState !== "enabled") return { id, state: "off", since: null, lastRun: null, wrong: null, about };
    return { id, state: "down", since: stamp(main.InactiveEnterTimestamp), lastRun: null, wrong: failed ? "Failed" : "Stopped", about };
  });
}

/** `ps -o lstart=` on the box, such as "Sat Nov 21 19:26:16 2026", read in the box's own zone (`+0800`). */
function psStamp(value: string | undefined, zone: string): number | null {
  const [, month, day, time, year] = /^\w+ (\w+) +(\d+) (\d\d:\d\d:\d\d) (\d{4})/.exec((value ?? "").trim()) ?? [];
  return month ? isoStamp(`${month} ${day} ${year} ${time} GMT${zone}`) : null;
}

/** The parts of a listing; throws when it has no `now` line, so the script did not run. */
export function parseListing(output: string): BoxListing {
  const records = output.split("\n").filter(Boolean).map(line => line.split("\t"));
  const now = records.find(fields => fields[0] === "now");
  if (!now) throw new Error(`the listing printed no now line: ${output.trim().slice(0, 300) || "(no output)"}`);
  const zone = now[2] ?? "+0000";
  const of = (kind: string): string[][] => records.filter(fields => fields[0] === kind);
  const line = (kind: string): string => of(kind)[0]?.slice(1).join("\t") ?? "";

  const units = of("unit").map(fields => Object.fromEntries(fields.slice(1).map(field => {
    const cut = field.indexOf("=");
    return [field.slice(0, cut), field.slice(cut + 1)];
  })));
  const containers = of("container").map(([, id = "", status, started, finished, , image = ""]): Runner => status === "running"
    ? { id, state: "up", since: isoStamp(started), lastRun: null, wrong: null, about: image }
    : { id, state: "down", since: isoStamp(finished), lastRun: null, wrong: `Container ${status}`, about: image });
  const jobs = of("job").map(([, name = "", last = ""]): Runner => {
    const [code, at] = last.trim().split(/\s+/);
    const ran = at ? { at: Number(at) * 1000, ok: code === "0" } : null;
    return { id: `job/${name}`, state: "waiting", since: null, lastRun: ran, wrong: ran && !ran.ok ? "Last run failed" : null, about: "" };
  });
  const agents = of("agent").map(([, id = "", pid = "", exit = "", timer, keep, since]): Runner => {
    if (!pid) return { id, state: "off", since: null, lastRun: null, wrong: null, about: "" };
    if (pid !== "-") return { id, state: "up", since: psStamp(since, zone), lastRun: null, wrong: null, about: "" };
    if (keep && !timer) return { id, state: "down", since: null, lastRun: null, wrong: `Stopped, exit ${exit}`, about: "" };
    return { id, state: "waiting", since: null, lastRun: { at: null, ok: exit === "0" }, wrong: exit === "0" ? null : `Last run failed, exit ${exit}`, about: "" };
  });
  const prime = [...line("prime").matchAll(/"version":"([^"]+)","isDefault":(true|false)/g)];
  const primeDaemon = (prime.find(m => m[2] === "true") ?? prime[0])?.[1] ?? null;
  const apps = of("app").flatMap(([, name = "", , since]): Runner[] => {
    // The Mac's Prime daemon has no launchd agent of its own, so its process is the runner; on Linux prime-agent-daemon.service is.
    if (name === "prime-daemon" && !since && !primeDaemon) return [];
    const at = psStamp(since, zone);
    return [at === null && name !== "prime-daemon"
      ? { id: `app/${name}`, state: "off", since: null, lastRun: null, wrong: null, about: "" }
      : { id: `app/${name}`, state: "up", since: at, lastRun: null, wrong: null, about: "" }];
  });

  const releases: Record<string, Release> = {};
  for (const [, name = "", link = "", json = ""] of of("release")) releases[name] ??= release(link, json);
  const appVersion = of("app").find(fields => fields[1] === "sw-factory-app")?.[2];
  const vendored = /at ([0-9a-f]{40})\W*\(([^)\s]+)\)/.exec(line("vendored"));
  return {
    runners: [...unitRunners(units), ...containers, ...jobs, ...agents, ...apps],
    releases,
    tools: { ...Object.fromEntries(of("tool").map(([, name = "", version = ""]) => [name, version])), ...(appVersion ? { "sw-factory-app": appVersion } : {}) },
    pi: /"version":\s*"([^"]+)"/.exec(line("pi"))?.[1] ?? null,
    primeVendored: vendored ? { version: vendored[2]!, sha: vendored[1]! } : null,
    primeDaemon,
    folders: of("folder").map(fields => fields[1] ?? "").filter(Boolean),
  };
}
