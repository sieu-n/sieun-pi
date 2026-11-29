/**
 * The names of the parts About lists. The list of parts on a box comes from the box (about-listing.ts `BoxListing`): each runner the box
 * printed becomes a row. This table only names a runner in plain words, says what it is for and which heading it sits under, and ties it
 * to its repo folder and release. A runner the table lacks still gets a row, under "Not named yet" with what the box says about it, and a
 * repo folder no runner uses is listed with what loads it, so a new unit or a dead folder shows without an edit here.
 */
import type { AboutFolder, AboutPart, PartVersion } from "../web/src/lib/api/types.ts";
import type { BoxListing, Runner } from "./about-listing.ts";

/** The headings, in the order the page shows them. */
export const GROUPS = ["Agents runtime", "Chat and wiki", "Accounts and usage", "Sync and upkeep", "Observability", "Box base", "Dev box helpers", "Not named yet", "Switched off"] as const;
type Group = (typeof GROUPS)[number];

interface Named {
  name: string;
  purpose: string;
  group: Group;
  /** The runner ids that are this part, one per way a box runs it (about-listing.ts `Runner.id`). */
  runs?: readonly string[];
  /** The repo folder its code lives in, which the commits-behind count reads. */
  folder?: string;
  /** Its folder under ~/.local/share, whose link or release.json gives the version. */
  release?: string;
  /** Its key in the listing's tools, for a part whose version is a number. */
  tool?: string;
  /** Listed on a box that has its release or tool and no runner for it, such as Node. */
  installed?: true;
}

const CATALOG: readonly Named[] = [
  { name: "pi-host", purpose: "Runs every sw factory agent", group: "Agents runtime", runs: ["pi-host", "com.sieun.pi-host"], folder: "packages/pi-host", release: "pi-host" },
  { name: "Agent relay", purpose: "Lets sw factory reach this box's agents", group: "Agents runtime", runs: ["pi-host-relay", "com.sieun.pi-host-relay"], folder: "components/prime-relay/agents", release: "pi-host" },
  { name: "Prime daemon", purpose: "Runs the owner's Prime chats and their jobs", group: "Agents runtime", runs: ["prime-agent-daemon", "app/prime-daemon"] },
  { name: "Prime daemon keeper", purpose: "Restarts the Prime daemon when it hangs", group: "Agents runtime", runs: ["com.sieun.prime-daemon-keeper"], folder: "legacy/prime/daemon-keeper" },
  { name: "Prime relay", purpose: "Lets the Prime chat reach this box's Prime daemon", group: "Agents runtime", runs: ["prime-relay", "com.sieun.prime-relay"], folder: "components/prime-relay", release: "prime-relay" },
  { name: "Session search index", purpose: "Full-text search over agent session transcripts", group: "Agents runtime", runs: ["box-sieun-pi/pi-history", "com.sieun.pi-history"], folder: "packages/pi-history", release: "pi-history" },

  { name: "sw factory", purpose: "This app and its server, port 5184", group: "Chat and wiki", runs: ["sieun-pi-apps-chat"], folder: "apps/chat", release: "sieun-pi-apps-chat" },
  { name: "sw factory Mac app", purpose: "The Mac window that opens sw factory", group: "Chat and wiki", runs: ["app/sw-factory-app"], folder: "apps/desktop", tool: "sw-factory-app" },
  { name: "Prime chat", purpose: "The owner's Prime chat, port 5182", group: "Chat and wiki", runs: ["sieun-pi-chat"], folder: "legacy/prime/user-history", release: "sieun-pi-chat" },
  { name: "Prime chat test copy", purpose: "Old test copy of the Prime chat, port 5183", group: "Chat and wiki", runs: ["sieun-pi-chat-pi"] },
  { name: "Wiki", purpose: "The wiki every agent writes to, port 5176", group: "Chat and wiki", runs: ["box-sieun-pi/wiki"], folder: "apps/wiki", release: "sieun-pi-wiki" },
  { name: "Meilisearch", purpose: "Search engine behind sw factory's search", group: "Chat and wiki", runs: ["box-sieun-pi/meilisearch"], tool: "meilisearch" },
  { name: "Wiki backup", purpose: "Commits wiki pages to a backup repo", group: "Chat and wiki", runs: ["job/wiki-backup"] },
  { name: "Chat backup", purpose: "Backs up sw factory's chat data each day", group: "Chat and wiki", runs: ["job/chat-backup"] },
  { name: "Speed sweep", purpose: "Speed test of sw factory screens, run on demand", group: "Chat and wiki", runs: ["job/p155-sweep"] },

  { name: "Account pool server", purpose: "Hands model accounts to agents on other boxes", group: "Accounts and usage", runs: ["pi-pool-serve"], folder: "packages/pi-pool", release: "pi-pool" },
  { name: "Account pool hook", purpose: "Picks a model account for each agent call", group: "Accounts and usage", runs: ["pi-pool-hookd"], folder: "packages/pi-pool", release: "pi-pool" },
  { name: "Account usage sampler", purpose: "Reads each model account's usage every minute", group: "Accounts and usage", runs: ["job/pi-pool-sample"], folder: "packages/pi-pool", release: "pi-pool" },
  { name: "Account pool client", purpose: "Asks us-metal02's pool for a model account", group: "Accounts and usage", folder: "packages/pi-pool", release: "pi-pool", installed: true },
  { name: "Usage collector", purpose: "Sends each model call's tokens and cost to prod", group: "Accounts and usage", runs: ["box-sieun-pi/usage-collector", "com.sieun.usage-collector"], folder: "components/usage-collector" },
  { name: "Prime usage feed", purpose: "Sends Prime's token counts to prod", group: "Accounts and usage", runs: ["box-sieun-pi/usage-feed", "com.sieun.usage-feed"], folder: "legacy/prime/usage-feed", release: "usage-feed" },
  { name: "Claude sign-in renewal", purpose: "Signs Claude accounts in again before logins expire", group: "Accounts and usage", runs: ["job/claude-grant-renew"] },
  { name: "Codex login refresh", purpose: "Refreshes the Codex login from the account pool", group: "Accounts and usage", runs: ["job/codex-pool-auth"] },

  { name: "prime-sync", purpose: "Keeps skills and rules equal on every box", group: "Sync and upkeep", runs: ["job/prime-sync", "com.sieun.prime-sync"], folder: "components/prime-sync", release: "prime-sync" },
  { name: "sieun-pi runtime copy", purpose: "The copy of sieun-pi that Prime loads from", group: "Sync and upkeep", release: "sieun-pi-runtime", installed: true },
  { name: "Watchdog", purpose: "Finds stuck Prime sessions and gets them moving", group: "Sync and upkeep", runs: ["prime-agent-watchdog", "com.sieun.prime-agent-watchdog"], folder: "components/watchdog", release: "prime-watchdog" },
  { name: "Session archive", purpose: "Archives job sessions idle over 24 hours", group: "Sync and upkeep", runs: ["job/session-archive"], folder: "components/session-archive", release: "session-archive" },
  { name: "Scratch reaper", purpose: "Deletes scratch folders that no job owns", group: "Sync and upkeep", runs: ["job/scratch-reaper", "com.sieun.scratch-reaper"], folder: "components/scratch-reaper" },
  { name: "Orphan reaper", purpose: "Stops processes left by ended sessions", group: "Sync and upkeep", runs: ["job/orphan-reaper"] },
  { name: "Box follow", purpose: "Brings this box's tools to the Mac's versions", group: "Sync and upkeep", runs: ["job/box-follow"] },
  { name: "Harness keeper wake", purpose: "Wakes the harness keeper agent once a day", group: "Sync and upkeep", runs: ["job/harness-keeper-wake"], folder: "components/standing-agents" },
  { name: "Chat heal", purpose: "Restarts the Prime chat when its alert reader stalls", group: "Sync and upkeep", runs: ["box-chat-heal"] },
  { name: "CI cache mirror", purpose: "Copies the CI run cache from us-metal02", group: "Sync and upkeep", runs: ["ai.virev.ci-cache-mirror"] },
  { name: "sshd reaper", purpose: "Ends ssh sessions whose other side is gone", group: "Sync and upkeep", runs: ["ai.virev.sshd-reap"] },
  { name: "Aside start", purpose: "Starts the Aside browser hidden at login", group: "Sync and upkeep", runs: ["ai.virev.aside-start"] },
  { name: "Night copy of wiki pages", purpose: "Old nightly copy of wiki pages to us-metal02", group: "Sync and upkeep", runs: ["com.sieun.box-takeover-night-copy"] },

  { name: "Harness feed", purpose: "Sends agent health numbers to prod", group: "Observability", runs: ["box-sieun-pi/harness-feed", "com.sieun.harness-feed"], folder: "components/harness-feed", release: "harness-feed" },
  { name: "Alloy", purpose: "Forwards this box's metrics to prod", group: "Observability", runs: ["obs/alloy", "ai.virev.devbox-alloy"] },
  { name: "node-exporter", purpose: "Reads this box's CPU, memory and disk", group: "Observability", runs: ["obs/node-exporter", "ai.virev.devbox-node-exporter"] },
  { name: "cAdvisor", purpose: "Reads each container's CPU and memory", group: "Observability", runs: ["obs/cadvisor"] },
  { name: "Prod box watch", purpose: "Posts to Slack when the prod box stops answering", group: "Observability", runs: ["metal-watch"] },
  { name: "Memory pressure metrics", purpose: "Turns the Mac's memory pressure into metrics", group: "Observability", runs: ["ai.virev.devbox-mac-pressure"] },
  { name: "Memory pressure feed", purpose: "Reads the Mac's memory pressure every 10 seconds", group: "Observability", runs: ["ai.virev.mac-pressure-feed"] },
  { name: "Memory guard", purpose: "Warns when the Mac runs short of memory", group: "Observability", runs: ["ai.virev.mac-memory-guard"] },
  { name: "Convex push metric", purpose: "Writes the Convex push state as a metric", group: "Observability", runs: ["ai.virev.devbox-mac-convex-push"] },

  { name: "Node", purpose: "Runs pi-host, the relays and the chats", group: "Box base", tool: "node", installed: true },
  { name: "Python", purpose: "Runs the pool, the watchdog and agent kernels", group: "Box base", tool: "python", installed: true },
  { name: "uv", purpose: "Installs Python packages for agents", group: "Box base", tool: "uv", installed: true },
  { name: "Tailscale", purpose: "Private network between the boxes", group: "Box base", runs: ["tailscaled"], tool: "tailscale", installed: true },
  { name: "Docker", purpose: "Runs every container on this box", group: "Box base", runs: ["docker"] },
  { name: "Komodo agent", purpose: "Starts our containers and jobs for Komodo", group: "Box base", runs: ["komodo-periphery/periphery"] },
  { name: "CPU protect", purpose: "Keeps agent control processes fast under load", group: "Box base", runs: ["cpu-protect"] },
  { name: "RCU boost", purpose: "Unsticks a kernel thread a stall warning names", group: "Box base", runs: ["rcu-boost"] },
  { name: "Memory protect", purpose: "Protects the daemon and chats when memory runs out", group: "Box base", runs: ["oom-protect"] },
  { name: "Huge page setting", purpose: "Turns off a memory setting that caused stalls", group: "Box base", runs: ["thp-defrag"] },
  { name: "Compressed swap", purpose: "Compresses memory before it goes to swap", group: "Box base", runs: ["zswap-zstd"] },
  { name: "SSH guard", purpose: "Closes SSH on the box's public port", group: "Box base", runs: ["ssh-public-guard"] },

  { name: "Network keeper", purpose: "Turns Wi-Fi off and on when the network hangs", group: "Dev box helpers", runs: ["ai.virev.devbox-mac-net-keeper"] },
  { name: "Reboot scheduler", purpose: "Reboots the Mac before 49 days of uptime", group: "Dev box helpers", runs: ["ai.virev.devbox-reboot"] },
  { name: "DNS heal", purpose: "Repairs the Mac's name lookups when they hang", group: "Dev box helpers", runs: ["ai.virev.dns-heal"] },
  { name: "Stay awake", purpose: "Keeps the Mac from sleeping", group: "Dev box helpers", runs: ["ai.virev.mac-stay-awake"] },
  { name: "Login health line", purpose: "Posts one health line after the Mac logs in", group: "Dev box helpers", runs: ["ai.virev.mac-login-health"] },
  { name: "Dev servers at login", purpose: "Starts the product dev servers at login", group: "Dev box helpers", runs: ["ai.virev.mac-pm2-boot"] },
  { name: "Dev servers keeper", purpose: "Keeps the product dev servers running", group: "Dev box helpers", runs: ["ai.virev.mac-pm2-keep"] },
  { name: "Dev server heal", purpose: "Restarts the Mac's dev servers when they hang", group: "Dev box helpers", runs: ["ai.virev.mac-devserver-heal"] },
  { name: "Dev stack forwards", purpose: "Keeps port forwards to the dev stack open", group: "Dev box helpers", runs: ["local.devstack-forwards"] },
  { name: "Checkout push", purpose: "Pushes the Mac's product branch", group: "Dev box helpers", runs: ["ai.virev.mac-push"] },
  { name: "Checkout take-in", purpose: "Merges staging into the Mac's product branch", group: "Dev box helpers", runs: ["ai.virev.mac-take-in"] },
  { name: "Branch fetch", purpose: "Fetches the sieun/dev branch every hour", group: "Dev box helpers", runs: ["ai.virev.mac-sieun-dev-fetch"] },
  { name: "Orphan clear", purpose: "Resets stray edits in the product checkout", group: "Dev box helpers", runs: ["ai.virev.mac-orphan-clear"] },
  { name: "TablePlus connections", purpose: "Builds the owner's database connection list", group: "Dev box helpers", runs: ["ai.virev.mac-tableplus"] },
  { name: "Focus stats upload", purpose: "Uploads the owner's focus stats", group: "Dev box helpers", runs: ["ai.virev.drifty-focus-upload"] },

  { name: "Old wiki commit job", purpose: "Committed wiki pages before the wiki moved", group: "Switched off", runs: ["wiki-box-commit"] },
  { name: "Computer-use driver", purpose: "Lets agents click on a virtual screen", group: "Switched off", runs: ["cua-driver"] },
  { name: "Virtual screen", purpose: "The screen the computer-use driver draws on", group: "Switched off", runs: ["xvfb"] },
  { name: "Reboot resume", purpose: "Restarted sessions once, after the 11-08 reboot", group: "Switched off", runs: ["metal02-reboot-resume"] },
];

/** The repo folders no runner names: what each is, and what loads it. A folder absent here and unused by every runner reads as dead. */
const LIBRARIES: Readonly<Record<string, Omit<AboutFolder, "path">>> = {
  "legacy/prime/deploy": { name: "Prime daemon unit", purpose: "The unit and wrapper that start Prime's daemon", loadedBy: "Used by the Prime daemon" },
  "legacy/prime/pi-pool-extension": { name: "Prime pool extension", purpose: "Gives each Prime session a pooled model account", loadedBy: "Loaded by the Prime daemon" },
  "legacy/prime/rules": { name: "Prime shutdown guard", purpose: "Refuses a command that would stop Prime's daemon", loadedBy: "Loaded by the owner's guards" },
  "legacy/prime/scripts": { name: "Prime helper scripts", purpose: "Match the SDK to the Prime version", loadedBy: "Run by hand" },
  "legacy/prime/skills": { name: "Prime-only skills", purpose: "Skills only Prime sessions load", loadedBy: "Loaded by the Prime daemon" },
  "legacy/prime/tests": { name: "Prime-only tests", purpose: "Tests of the Prime-only pieces", loadedBy: "Run by the repo's checks" },
  "legacy/prime/utils": { name: "Prime version helpers", purpose: "Read Prime's version and context", loadedBy: "Loaded by scripts and tests" },
  "legacy/prime/idle-reaper": { name: "Idle reaper", purpose: "Stopped idle Prime workers until 11-13", loadedBy: null },
  "packages/pi-claude-rules": { name: "Claude rules loader", purpose: "Loads a repo's .claude rules into each session", loadedBy: "Loaded by pi-host and Prime" },
  "packages/pi-family": { name: "Shared agent tables", purpose: "Tables the Pi packages share", loadedBy: "Loaded by pi-host" },
  "packages/pi-harness": { name: "Agent memory", purpose: "Gives each agent its saved memory and notes", loadedBy: "Loaded by pi-host" },
  "packages/pi-rlm": { name: "Agent kernel", purpose: "Gives agents Python, subagents and messages", loadedBy: "Loaded by pi-host" },
  "packages/pi-testkit": { name: "Test helpers", purpose: "A fake model for tests of the Pi packages", loadedBy: "Loaded by tests" },
  "packages/sieun-rules": { name: "Owner's guards", purpose: "Block actions the owner's rules forbid", loadedBy: "Loaded by pi-host and Prime" },
};

/** How many commits on main changed `folder` since `sha`, when the checkout could tell. */
export type Behind = (sha: string, folder: string) => number | null;

/** The plain version number in what a tool printed, such as "26.12.1" in "v26.12.1" and "3.11.17" in "Python 3.11.17". */
const number = (text: string): string => /\d+(?:\.\d+)+[\w.-]*/.exec(text)?.[0] ?? text;

function versionOf(named: Named | undefined, runner: Runner | undefined, listing: BoxListing, behind: Behind): PartVersion | null {
  const release = named?.release ? listing.releases[named.release] : undefined;
  if (release) {
    return { label: release.sha ? release.sha.slice(0, 7) : release.name, sha: release.sha, behind: release.sha && named?.folder ? behind(release.sha, named.folder) : null, installedAt: release.at ?? null, newer: null };
  }
  const tool = named?.tool ? listing.tools[named.tool] : undefined;
  if (tool) return { label: number(tool), sha: null, behind: null, installedAt: null, newer: null };
  if (named?.name === "Prime daemon" && listing.primeDaemon) return { label: listing.primeDaemon, sha: null, behind: null, installedAt: null, newer: null };
  // A container of a published image carries its version in the tag; our own containers run the one box image.
  const tag = runner && !runner.about.startsWith("virev-box") ? /^[\w./-]+:([\w.-]+)$/.exec(runner.about)?.[1] : undefined;
  return tag ? { label: number(tag), sha: null, behind: null, installedAt: null, newer: null } : null;
}

/** Whether `latest` is a higher x.y.z than `used`, so "1.6.1" is newer than "1.4.0"; a pre-release tag after the numbers is ignored. */
export function newer(latest: string, used: string): boolean {
  const parts = (version: string): number[] => version.split(/[-+]/)[0]!.split(".").map(part => Number(part) || 0);
  const [a, b] = [parts(latest), parts(used)];
  for (let at = 0; at < Math.max(a.length, b.length); at += 1) {
    const diff = (a[at] ?? 0) - (b[at] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

/** Every part of one box, in the order the page shows it: one row per runner the box printed, then what is installed with no runner. */
export function partsOf(listing: BoxListing, piLatest: string | null, behind: Behind): AboutPart[] {
  const byRunner = new Map(CATALOG.flatMap(named => (named.runs ?? []).map(id => [id, named] as const)));
  const ran = new Set<Named>();
  const parts: (AboutPart & { order: number })[] = listing.runners.map(runner => {
    const named = byRunner.get(runner.id);
    if (named) ran.add(named);
    return {
      id: runner.id, name: named?.name ?? runner.id, purpose: named?.purpose ?? runner.about,
      group: runner.state === "off" ? "Switched off" : named?.group ?? "Not named yet",
      state: runner.state, since: runner.since, lastRun: runner.lastRun, version: versionOf(named, runner, listing, behind), wrong: runner.wrong,
      order: named ? CATALOG.indexOf(named) : CATALOG.length,
    };
  });
  for (const named of CATALOG) {
    if (!named.installed || ran.has(named) || [...ran].some(other => named.release !== undefined && other.release === named.release)) continue;
    const version = versionOf(named, undefined, listing, behind);
    if (version) parts.push({ id: named.name, name: named.name, purpose: named.purpose, group: named.group, state: null, since: null, lastRun: null, version, wrong: null, order: CATALOG.indexOf(named) });
  }
  const host = parts.findIndex(part => part.name === "pi-host");
  if (listing.pi) {
    const out = piLatest && newer(piLatest, listing.pi) ? piLatest : null;
    parts.push({ id: "Pi", name: "Pi", purpose: "The agent library pi-host loads", group: "Agents runtime", state: null, since: null, lastRun: null, version: { label: listing.pi, sha: null, behind: null, installedAt: null, newer: out }, wrong: null, order: (parts[host]?.order ?? 0) + 0.1 });
  }
  if (listing.primeVendored) {
    parts.push({ id: "Prime prompt copy", name: "Prime prompt copy", purpose: "pi-host's prompt code, copied from Prime", group: "Agents runtime", state: null, since: null, lastRun: null, version: { label: listing.primeVendored.sha.slice(0, 7), sha: null, behind: null, installedAt: null, newer: null }, wrong: null, order: (parts[host]?.order ?? 0) + 0.2 });
  }
  const groupAt = (part: AboutPart): number => GROUPS.indexOf(part.group as Group);
  return parts
    .sort((a, b) => groupAt(a) - groupAt(b) || a.order - b.order || a.name.localeCompare(b.name))
    .map(({ order: _order, ...part }) => part);
}

/** Each `sha folder` pair whose commits-behind count the parts of `listing` show. */
export function behindPairs(listing: BoxListing): [sha: string, folder: string][] {
  return CATALOG.flatMap(named => {
    const sha = named.release ? listing.releases[named.release]?.sha : null;
    return sha && named.folder ? [[sha, named.folder] as [string, string]] : [];
  });
}

/** The repo folders that no runner on any of the boxes uses, with what loads each; a folder nothing loads comes first. */
export function unusedFolders(listings: BoxListing[]): AboutFolder[] {
  const run = new Set(listings.flatMap(listing => listing.runners.map(runner => runner.id)));
  const used = new Set(CATALOG.filter(named => named.folder && ((named.runs ?? []).some(id => run.has(id)) || (named.installed && listings.some(listing => named.release && listing.releases[named.release])))).map(named => named.folder!));
  const folders = [...new Set(listings.flatMap(listing => listing.folders))].filter(path => !used.has(path) && ![...used].some(folder => folder.startsWith(`${path}/`)));
  return folders
    .map((path): AboutFolder => ({ path, ...(LIBRARIES[path] ?? { name: path, purpose: "", loadedBy: null }) }))
    .sort((a, b) => Number(a.loadedBy !== null) - Number(b.loadedBy !== null) || a.path.localeCompare(b.path));
}
