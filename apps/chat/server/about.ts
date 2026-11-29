/**
 * GET /api/about: every part of the agent setup each box runs, with its version and whether it is up. A box's parts come from one listing
 * of the box (about-listing-script.ts, run through the box's agent relay `check` op, so pi-host needs no new op), and about-catalog.ts names them.
 * The route answers from the last listing of each box at once and starts a fresh one behind the answer, because a listing shells out on
 * the box: on 11-29 the route took 1.68 s per call while it read each box before it answered, and the listing took 9.2 s on us-metal02
 * under a load average of 360. The last listing of each box stays in `<data dir>/about.json`, so an away box shows its last parts across
 * a server restart, and the newest Pi on npm is read at most once an hour. `watchAbout` also reads each relay box when its link comes up
 * and every hour while it stays up, so a box that goes away keeps a read from its last hour up rather than from the last time someone
 * opened About (the Mac showed an 11-25 read on 11-27).
 */
import { join } from "node:path";
import type { AboutHost, AboutReport } from "../web/src/lib/api/types.ts";
import { runCheck } from "../../../legacy/prime/user-history/src/wakes.ts";
import { behindPairs, partsOf, unusedFolders } from "./about-catalog.ts";
import { LISTING_SCRIPT, parseListing, readAll, type BoxCheck, type BoxListing } from "./about-listing.ts";
import { FixtureHost } from "./host/fixture.ts";
import { MultiHost } from "./host/multi-host.ts";
import type { LinkState } from "./host/relay-host.ts";
import type { Host } from "./host/types.ts";
import { readJson, writeJson } from "./store.ts";

export const ABOUT_FILE = "about.json";
const NPM_LATEST = "https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest";
/** The owner's ask (#sw-factory-build p244): npm is read at most once an hour. */
const NPM_EVERY_MS = 3_600_000;
/** The relay's `check` op needs a positive timeout; the listing took 9.2 s on us-metal02 under a load average of 360 and 2.2 s on the Mac on 11-29. */
const READ_MS = 60_000;
/** The parent's ask on 11-27 (d8 Area review): an up relay box is read at most once an hour beside its read on each link up. */
const BOX_EVERY_MS = 3_600_000;

/** A box the About page reads: whether its link is up, and how to run a shell command there. */
export interface AboutBox { box: string; up: boolean; check: BoxCheck }

/** A relay link `About.watch` follows: its box name, its link state and changes, and its `check` op. */
export interface AboutRelay {
  name: string;
  state: () => LinkState;
  onLink: (listener: (link: LinkState) => void) => () => void;
  check: BoxCheck;
}

interface Saved {
  boxes: Record<string, { readAt: number; listing: BoxListing }>;
  piLatest: { version: string; checkedAt: number } | null;
  /** The commits on main that changed a part's folder since its installed commit, by `<sha> <folder>`. */
  behind: Record<string, number>;
}

/**
 * Counts, in the first sieun-pi checkout of the box `check` runs on, the commits on origin/main that changed each folder since each sha.
 * A sha the checkout lacks prints no line, so its part shows no count.
 */
export async function commitsBehind(check: BoxCheck, pairs: [sha: string, folder: string][], timeoutMs: number): Promise<Record<string, number>> {
  if (!pairs.length) return {};
  const script = [
    `for g in "$HOME/src/sieun-pi" "$HOME/Documents/Github/sieun-pi"; do [ -d "$g/.git" ] && cd "$g" && break; done`,
    `b() { n=$(git rev-list --count "$1..origin/main" -- "$2") && printf 'behind\\t%s\\t%s\\t%s\\n' "$1" "$2" "$n"; }`,
    ...pairs.map(([sha, folder]) => `b ${sha} ${folder}`),
  ].join("\n");
  const lines = (await readAll(check, script, timeoutMs, `behind.${process.pid}`)).split("\n").map(line => line.split("\t"));
  return Object.fromEntries(lines.filter(fields => fields[0] === "behind" && /^\d+$/.test(fields[3] ?? "")).map(([, sha, folder, count]) => [`${sha} ${folder}`, Number(count)]));
}

/** The newest @earendil-works/pi-coding-agent on npm. */
export async function npmLatest(): Promise<string> {
  const answer = await fetch(NPM_LATEST);
  if (!answer.ok) throw new Error(`npm answered ${answer.status}`);
  const { version } = (await answer.json()) as { version?: unknown };
  if (typeof version !== "string") throw new Error("npm's latest has no version");
  return version;
}

export class About {
  private readonly saved: Saved;
  private npmTriedAt = -Infinity;
  private npm?: Promise<void>;
  /** The read of each box on its way, so two opens of About start one listing. */
  private readonly out = new Map<string, Promise<void>>();
  /** Why the last read of an up box failed; cleared by its next good read. */
  private readonly errors = new Map<string, string>();

  /** `git` runs a command where the sieun-pi checkout is, for the commits-behind counts; without it no part shows one. */
  constructor(private readonly file: string, private readonly fetchLatest: () => Promise<string> = npmLatest, private readonly now: () => number = Date.now, private readonly git?: BoxCheck) {
    const saved = readJson<Partial<Saved>>(file, {});
    // A box saved before 11-30 holds `versions` and no listing, so it reads as never read until its first listing lands.
    const boxes = Object.fromEntries(Object.entries(saved.boxes ?? {}).filter(([, box]) => box?.listing));
    this.saved = { boxes, piLatest: saved.piLatest ?? null, behind: saved.behind ?? {} };
  }

  /**
   * The last listing of each box, answered at once, with a fresh read of every up box started behind it. `wait` answers after those reads
   * landed, for the page's second read and its refresh button.
   */
  async report(boxes: AboutBox[], wait = false): Promise<AboutReport> {
    const reads = [...boxes.filter(box => box.up).map(box => this.start(box)), this.latest()];
    if (wait) await Promise.all(reads);
    const hosts = boxes.map((box): AboutHost => {
      const last = this.saved.boxes[box.box];
      const parts = last ? partsOf(last.listing, this.saved.piLatest?.version ?? null, (sha, folder) => this.saved.behind[`${sha} ${folder}`] ?? null) : null;
      return { box: box.box, state: box.up ? "up" : "away", readAt: last?.readAt ?? null, parts, error: box.up ? this.errors.get(box.box) ?? null : null };
    });
    const listings = boxes.flatMap(box => this.saved.boxes[box.box]?.listing ?? []);
    return { checkedAt: this.now(), reading: this.out.size > 0, hosts, folders: unusedFolders(listings) };
  }

  /** Resolves once every read on its way has landed. */
  settled(): Promise<unknown> {
    return Promise.all(this.out.values());
  }

  /** Reads each relay that is up now, each one again when its link comes up, and every up one each `everyMs`; returns the stop. */
  watch(relays: AboutRelay[], everyMs = BOX_EVERY_MS): () => void {
    const readRelay = (relay: AboutRelay): void => {
      void this.start({ box: relay.name, up: true, check: (command, timeoutMs) => relay.check(command, timeoutMs) });
    };
    const readUp = (): void => { for (const relay of relays) if (relay.state().state === "up") readRelay(relay); };
    const offs = relays.map(relay => relay.onLink(link => { if (link.state === "up") readRelay(relay); }));
    const timer = setInterval(readUp, everyMs);
    timer.unref?.();
    readUp();
    return () => {
      clearInterval(timer);
      for (const off of offs) off();
    };
  }

  private start(box: AboutBox): Promise<void> {
    let reading = this.out.get(box.box);
    if (!reading) {
      reading = this.read(box).then(() => this.errors.delete(box.box), (thrown: unknown) => this.errors.set(box.box, thrown instanceof Error ? thrown.message : String(thrown)))
        .then(() => { this.out.delete(box.box); });
      this.out.set(box.box, reading);
    }
    return reading;
  }

  private async read(box: AboutBox): Promise<void> {
    const listing = parseListing(await readAll(box.check, LISTING_SCRIPT, READ_MS));
    this.saved.boxes[box.box] = { readAt: this.now(), listing };
    if (this.git) Object.assign(this.saved.behind, await commitsBehind(this.git, behindPairs(listing), READ_MS).catch(() => ({})));
    writeJson(this.file, this.saved);
  }

  /** Reads npm when the last try is an hour old; a failed try keeps the last version and waits the hour too. */
  private latest(): Promise<void> {
    if (this.npm) return this.npm;
    if (this.now() - Math.max(this.npmTriedAt, this.saved.piLatest?.checkedAt ?? -Infinity) < NPM_EVERY_MS) return Promise.resolve();
    this.npmTriedAt = this.now();
    this.npm = this.fetchLatest()
      .then(version => {
        this.saved.piLatest = { version, checkedAt: this.now() };
        writeJson(this.file, this.saved);
      })
      .catch(() => {})
      .finally(() => { this.npm = undefined; });
    return this.npm;
  }
}

/** Each box GET /api/about reads, the chat's own first: a relay box through its relay, and a box without one on this machine. */
export function aboutBoxes(host: Host, self: string): AboutBox[] {
  if (host instanceof FixtureHost) return host.aboutBoxes();
  if (!(host instanceof MultiHost)) return [{ box: self, up: true, check: runCheck }];
  return host.list().map(({ box }): AboutBox => {
    const relay = host.relay(box);
    return relay ? { box, up: relay.state().state === "up", check: (command, timeoutMs) => relay.check(command, timeoutMs) } : { box, up: true, check: runCheck };
  });
}

const abouts = new WeakMap<Host, About>();

function aboutOf(host: Host, dataDir: string): About {
  let about = abouts.get(host);
  if (!about) abouts.set(host, about = host instanceof FixtureHost ? new About(join(dataDir, ABOUT_FILE), host.piLatest) : new About(join(dataDir, ABOUT_FILE), npmLatest, Date.now, runCheck));
  return about;
}

export function aboutReport(host: Host, self: string, dataDir: string, wait = false): Promise<AboutReport> {
  return aboutOf(host, dataDir).report(aboutBoxes(host, self), wait);
}

/** Starts `About.watch` over every relay box of the server's host, with the same About as GET /api/about; returns the stop. */
export function watchAbout(host: MultiHost, dataDir: string): () => void {
  return aboutOf(host, dataDir).watch(host.relays());
}
