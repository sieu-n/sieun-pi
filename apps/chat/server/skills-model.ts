/**
 * The pure side of the skills DB (server/skills-db.ts): the scanner's facts parsed at the edge, which skill each folder on disk belongs to,
 * the rule verdicts, which thread kinds see a skill, and the plan `sw skills apply` runs. Nothing here touches the disk or the database.
 *
 * A skill is one source: a git folder (repo plus path), an upstream package the owner installed, a harness entry, or a local folder that
 * no repo or package holds. Every folder the scanner saw belongs to the source its path and checkout name, and a symlink belongs to the
 * source of the folder it points at.
 */
import { basename, relative } from "node:path";
import { BLOAT_BYTES } from "./skill-bloat.ts";
import {
  HIDDEN_NO_FOLDER, SKILL_RUNTIMES, THREAD_KINDS, type ApplyStep, type CopyRole, type DeepSectionItem, type DriftItem, type InstallState, type SkillOwner, type SkillRuntime, type SkillSight,
  type SkillSource, type SkillThresholds, type SkillTreeNode, type SkillUse30d, type SkillVerdictRow, type ThreadKind,
} from "../web/src/lib/api/shared/skills.ts";
import { COMM_LISTED, listedSkills, type ListKind } from "../../../packages/pi-host/src/durable/skill-lists.ts";

/** One folder, file or link the scanner saw (scripts/skills-inventory.py `copies`). */
export type FactCopy = {
  box: string;
  path: string;
  realPath: string;
  linkTarget: string | null;
  exists: boolean;
  name: string;
  description: string;
  source: string;
  root: string;
  how: string;
  runtimes: SkillRuntime[];
  hash: string | null;
  lines: number | null;
  /** The SKILL.md's own bytes, which the bloat rule measures. */
  bytes: number | null;
  /** The whole skill folder's bytes, its scripts and references included. */
  folderBytes: number | null;
  files: number | null;
  mtime: string | null;
  skillMd: string | null;
  checkout: {
    root: string; remote: string | null; branch: string | null; headAt: string | null; upstreamAt: string | null; behind: number; fetchedAt: string | null; tracked: boolean;
    /** `git status` entries other than a deleted tracked file, and commits on HEAD no remote holds; null when the scanner did not say. */
    dirty: number | null; unpushed: number | null;
    /**
     * The checkout against its own branch (scripts/skills-inventory.py `own_branch`): whether it is a linked worktree, and the commits it
     * lacks from its branch's own upstream with that upstream's last commit time, null with no upstream. A row from an older scanner has none.
     */
    linked?: boolean | null; mainRoot?: string | null; ownBehind?: number | null; ownUpstreamAt?: string | null;
  } | null;
  dmi: boolean;
  pythonImport: string | null;
  deadRefs: string[];
  /** The repo's rule files the skill's owner also owns, repo-relative, from `metadata: rules:` in its SKILL.md. */
  rules: string[];
  text: string | null;
  /**
   * The `##` sections past the scanner's read length that the file's first part never names (scripts/skills-inventory.py `deep_sections`),
   * the last commit that changed the SKILL.md, and the upstream URL of a file that is byte for byte what its upstream ships. A row an
   * older scanner or server stored has none of the three.
   */
  deepSections?: { readChars: number; sections: { heading: string; offset: number }[] } | null;
  lastSha?: string | null;
  asShipped?: string | null;
};

export type BoxSettings = {
  primeSkills: string[];
  primeBundledSkills: Record<string, boolean>;
  claudeEnabledPlugins: Record<string, boolean>;
  repos: Record<string, string[]>;
};

/** One transcript folder a box's scan counted use from, and how many of its files it could not read. */
export type UsageStore = { path: string; kind: string; files: number; unreadFiles: number; firstError: string | null };

/** `roots` are the fixed folders the box's scan tried, present or not, or null in a file from a scanner before 6d23cea72. */
export type FactBox = {
  box: string; scannedAt: string | null; ok: boolean; error: string | null; seconds: number | null; settings: BoxSettings | null; usageStores: UsageStore[];
  roots: string[] | null;
};

/** One SKILL.md path a use opened, per thread kind, as the transcript wrote it (absolute, `~/...` or relative to the thread's folder). */
export type PathUse = { box: string; path: string; kind: ThreadKind; uses: number; sessions: number };
/** The use of one name summed over boxes: counts and kinds add, paths join, and the last use is the latest. */
export function sumUse(parts: readonly FactUse[]): FactUse {
  const byKind: SkillUse30d["byKind"] = {};
  for (const part of parts) {
    for (const [kind, tally] of Object.entries(part.byKind) as [ThreadKind, { uses: number; sessions: number }][]) {
      const cur = byKind[kind] ?? { uses: 0, sessions: 0 };
      byKind[kind] = { uses: cur.uses + tally.uses, sessions: cur.sessions + tally.sessions };
    }
  }
  return {
    uses30d: parts.reduce((n, p) => n + p.uses30d, 0), sessions30d: parts.reduce((n, p) => n + p.sessions30d, 0),
    lastUse: parts.map(p => p.lastUse).filter((x): x is string => x !== null).sort().at(-1) ?? null, byKind, byPath: parts.flatMap(p => p.byPath),
  };
}

export type FactUse = { uses30d: number; sessions30d: number; lastUse: string | null; byKind: SkillUse30d["byKind"]; byPath: PathUse[] };

/** `coverage` is the scanner's COVERAGE, which it raises each time it walks more folders; an inventory without it is coverage 1. */
/** `usageByBox` holds each counted box's own use, so a box that is asleep keeps its last counts in the DB instead of dropping out. */
export type Facts = {
  generatedAt: string | null; coverage: number; boxes: FactBox[]; copies: FactCopy[]; usage: Map<string, FactUse>; usageByBox: Map<string, Map<string, FactUse>>;
  usageCounted: boolean;
  /** Whether the scanner marked the file finished, which it does only once every box was tried, right before it writes the file. */
  finished: boolean;
};

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v !== "") : []);
const flags = (value: unknown): Record<string, boolean> =>
  isObject(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean")) : {};
const isRuntime = (value: string): value is SkillRuntime => (SKILL_RUNTIMES as readonly string[]).includes(value);
const isKind = (value: string): value is ThreadKind => (THREAD_KINDS as readonly string[]).includes(value);

function parseDeepSections(raw: unknown): FactCopy["deepSections"] {
  if (!isObject(raw) || !Array.isArray(raw.sections)) return null;
  const readChars = num(raw.readChars);
  const sections = raw.sections.filter(isObject).flatMap(s => {
    const [heading, offset] = [str(s.heading), num(s.offset)];
    return heading && offset !== null ? [{ heading, offset }] : [];
  });
  return readChars !== null && sections.length ? { readChars, sections } : null;
}

function parseCopy(raw: Json): FactCopy | null {
  const box = str(raw.box);
  const path = str(raw.path);
  if (!box || !path) return null;
  const kind = str(raw.harnessKind);
  if (kind && kind !== "skill" && kind !== "subagent") return null;
  const checkout = isObject(raw.checkout) && str(raw.checkout.root)
    ? {
      root: String(raw.checkout.root), remote: str(raw.checkout.remote), branch: str(raw.checkout.branch), headAt: str(raw.checkout.headAt),
      upstreamAt: str(raw.checkout.upstreamAt), behind: num(raw.checkout.behind) ?? 0, fetchedAt: str(raw.checkout.fetchedAt), tracked: raw.checkout.tracked === true,
      dirty: num(raw.checkout.dirty), unpushed: num(raw.checkout.unpushed),
      linked: typeof raw.checkout.linked === "boolean" ? raw.checkout.linked : null, mainRoot: str(raw.checkout.mainRoot), ownBehind: num(raw.checkout.ownBehind), ownUpstreamAt: str(raw.checkout.ownUpstreamAt),
    }
    : null;
  return {
    box, path, realPath: str(raw.realPath) ?? path, linkTarget: str(raw.linkTarget), exists: raw.exists !== false, name: str(raw.name) ?? basename(path),
    description: str(raw.description) ?? "", source: str(raw.source) ?? "", root: str(raw.root) ?? "", how: str(raw.how) ?? "",
    runtimes: strings(raw.runtimes).filter(isRuntime), hash: str(raw.hash), lines: num(raw.lines),
    bytes: num(raw.skillMdBytes) ?? (num(raw.files) === 1 ? num(raw.sizeBytes) : typeof raw.text === "string" ? Buffer.byteLength(raw.text) : null), folderBytes: num(raw.sizeBytes), files: num(raw.files),
    mtime: str(raw.mtime), skillMd: str(raw.skillMd), checkout, dmi: raw.disableModelInvocation === true, pythonImport: str(raw.pythonImport),
    deadRefs: strings(raw.deadRefs), rules: strings(raw.rules), text: typeof raw.text === "string" ? raw.text : null,
    deepSections: parseDeepSections(raw.deepSections), lastSha: str(raw.lastSha), asShipped: str(raw.asShipped),
  };
}

function parseSettings(raw: unknown): BoxSettings | null {
  if (!isObject(raw)) return null;
  const repos = isObject(raw.repos) ? Object.fromEntries(Object.entries(raw.repos).map(([repo, list]) => [repo, strings(list)])) : {};
  return { primeSkills: strings(raw.primeSkills), primeBundledSkills: flags(raw.primeBundledSkills), claudeEnabledPlugins: flags(raw.claudeEnabledPlugins), repos };
}

function parseUse(raw: Json): FactUse {
  const byKind: SkillUse30d["byKind"] = {};
  for (const [kind, tally] of Object.entries(isObject(raw.byKind) ? raw.byKind : {})) {
    if (isKind(kind) && isObject(tally)) byKind[kind] = { uses: num(tally.uses) ?? 0, sessions: num(tally.sessions) ?? 0 };
  }
  const byPath = (Array.isArray(raw.byPath) ? raw.byPath : []).filter(isObject).flatMap(p => {
    const [box, path, kind] = [str(p.box), str(p.path), str(p.kind)];
    return box && path && kind && isKind(kind) ? [{ box, path, kind, uses: num(p.uses) ?? 0, sessions: num(p.sessions) ?? 0 }] : [];
  });
  return { uses30d: num(raw.uses30d) ?? 0, sessions30d: num(raw.sessions30d) ?? 0, lastUse: str(raw.lastUse), byKind, byPath };
}

/** The scanner's inventory.json as facts, or null when it carries no `copies` list (a scanner from before the skills DB). */
export function parseFacts(raw: unknown): Facts | null {
  if (!isObject(raw) || !Array.isArray(raw.copies)) return null;
  const boxes = (Array.isArray(raw.boxes) ? raw.boxes : []).filter(isObject).flatMap(b => {
    const box = str(b.box);
    const usageStores = (Array.isArray(b.usageStores) ? b.usageStores : []).filter(isObject).map(u => ({
      path: str(u.path) ?? "", kind: str(u.kind) ?? "", files: num(u.files) ?? 0, unreadFiles: num(u.unreadFiles) ?? 0, firstError: str(u.firstError),
    }));
    const roots = Array.isArray(b.roots) ? strings(b.roots) : null;
    return box ? [{ box, scannedAt: str(b.scannedAt), ok: b.ok !== false, error: str(b.error), seconds: num(b.seconds), settings: parseSettings(b.settings), usageStores, roots }] : [];
  });
  const uses = (from: unknown) => new Map(Object.entries(isObject(from) ? from : {}).flatMap(([name, use]) => (isObject(use) ? [[name, parseUse(use)] as const] : [])));
  const usageByBox = new Map(Object.entries(isObject(raw.usageByBox) ? raw.usageByBox : {}).map(([box, byName]) => [box, uses(byName)] as const));
  return {
    generatedAt: str(raw.generatedAt), coverage: num(raw.coverage) ?? 1, boxes, copies: raw.copies.filter(isObject).flatMap(c => parseCopy(c) ?? []), usage: uses(raw.usage),
    usageByBox, usageCounted: raw.usageCounted === true, finished: raw.finished === true,
  };
}

/**
 * The share of a transcript folder's files a scan may leave unread and still count use for that box. Whole scans read every file: on 12-06
 * at 00:30Z metal's scan read all 22,765 Prime transcripts. The scan of 00:08Z, which a test's server started in a job's environment, where
 * global-rules refuses another session's transcripts, read none of 22,744, and its ingest dropped 18 skills' use and marked 2 more unused.
 * Prime skill uses on metal in the DB were 72,242 on 12-05 at 19:30Z, 0 after that ingest and 72,761 after the next whole scan.
 */
export const UNREAD_SHARE = 0.1;

/** The roots the DB last took for a box, at the scanner coverage they came with (meta `roots:<box>`). */
export type AcceptedRoots = { coverage: number; roots: string[] };

/**
 * Why an inventory is no whole scan, one line per gap, or none when the DB may take it: the scanner did not mark it finished, a box that
 * scanned left out a root its last taken scan at the same coverage tried, or it left over UNREAD_SHARE of a transcript folder unread. A box
 * whose scan failed is no gap, because the ingest keeps that box's last good rows. A scanner that drops a root on purpose raises coverage.
 */
export function scanGaps(facts: Facts, accepted: ReadonlyMap<string, AcceptedRoots>): string[] {
  const gaps = facts.finished ? [] : ["the scanner did not mark the file finished"];
  for (const box of facts.boxes.filter(b => b.ok)) {
    const last = accepted.get(box.box);
    if (last && last.coverage === facts.coverage) {
      const missing = last.roots.filter(root => !(box.roots ?? []).includes(root));
      if (missing.length) gaps.push(`${box.box}'s scan tried ${missing.length} fewer of the ${last.roots.length} roots its last taken scan tried, such as ${missing.slice(0, 3).join(", ")}`);
    }
    for (const u of box.usageStores.filter(u => u.files > 0 && u.unreadFiles > u.files * UNREAD_SHARE)) {
      gaps.push(`${box.box}'s scan left ${Math.round((u.unreadFiles / u.files) * 100)}% of ${u.path} unread, ${u.unreadFiles.toLocaleString("en-US")} of ${u.files.toLocaleString("en-US")} files, over the ${UNREAD_SHARE * 100}% a whole scan may leave${u.firstError ? ` (${u.firstError.slice(0, 160)})` : ""}`);
    }
  }
  return gaps;
}

// Which skill a folder belongs to

export type Identity = { key: string; name: string; source: SkillSource };

const RUNTIME_COPY = /\/sieun-pi-runtime\/(?:current|releases\/[^/]+)\/(.+)$/;
const PIHOST_COPY = /\/pi-host\/(?:current|release-[^/]+)\/(packages\/.+)$/;
/**
 * Two link targets name the same skill when they differ only in the sieun-pi runtime or pi-host release folder. prime-sync relinks the Mac's
 * ~/.prime/agent/skills into each new runtime release, which on 11-22 showed 29 links as wrong-link an hour after the seed.
 */
export function sameLink(a: string | null, b: string | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  const unpin = (t: string) => t.replace(/\/sieun-pi-runtime\/releases\/[^/]+\//, "/sieun-pi-runtime/current/").replace(/\/pi-host\/release-[^/]+\//, "/pi-host/current/");
  return unpin(a) === unpin(b);
}

const PLUGIN = /\/\.(claude|codex)\/plugins\/cache\/([^/]+)\/([^/]+)\/[^/]+\/skills\//;
const PRIME_BUNDLE = /\/prime-agent\/releases\/[^/]+\/skills\//;

/** The repo a checkout holds: its origin's last path part, else the checkout folder's name. */
export function repoName(checkout: NonNullable<FactCopy["checkout"]>): string {
  const remote = checkout.remote?.replace(/\.git$/, "").split(/[/:]/).filter(Boolean).at(-1);
  return remote || basename(checkout.root);
}

export function sourceKey(source: SkillSource, name: string): string {
  switch (source.kind) {
    case "git":
      return `git:${source.repo}/${source.path}`;
    case "upstream":
      return `upstream:${source.package}/${name}`;
    case "harness":
      return `harness:${source.entryKind}/${source.entryId}`;
    case "local":
      return `local:${source.box}:${source.path}`;
    default: {
      const _exhaustive: never = source;
      return _exhaustive;
    }
  }
}

/** The source of a real folder (not a link), from its checkout, then its path. */
export function identifyFolder(copy: Pick<FactCopy, "box" | "path" | "realPath" | "name" | "source" | "checkout">): Identity {
  const name = copy.name;
  const path = copy.realPath;
  const git = (repo: string, rel: string): Identity => ({ key: "", name, source: { kind: "git", repo, path: rel } });
  const up = (pkg: string, url: string | null = null): Identity => ({ key: "", name, source: { kind: "upstream", package: pkg, url } });
  let id: Identity;
  if (copy.source.startsWith("harness-")) {
    const [, kind = "", ...rest] = copy.path.split(":");
    id = { key: "", name, source: { kind: "harness", entryKind: kind, entryId: rest.join(":") } };
  } else if (copy.checkout?.tracked) id = git(repoName(copy.checkout), relative(copy.checkout.root, copy.path));
  else if (RUNTIME_COPY.test(path) || RUNTIME_COPY.test(copy.path)) id = git("sieun-pi", (RUNTIME_COPY.exec(copy.path) ?? RUNTIME_COPY.exec(path))![1]!);
  else if (PIHOST_COPY.test(path) || PIHOST_COPY.test(copy.path)) id = git("sieun-pi", (PIHOST_COPY.exec(copy.path) ?? PIHOST_COPY.exec(path))![1]!);
  else if (PRIME_BUNDLE.test(path)) id = up("prime-agent");
  else if (PLUGIN.test(path)) {
    const [, tool, market, plugin] = PLUGIN.exec(path)!;
    id = up(`${tool}-plugin:${plugin}@${market}`);
  } else if (path.includes("/.codex/skills/.system/")) id = up("codex-system");
  else if (path.includes("/.claude/skills/synced/")) id = up("claude.ai");
  else if (copy.source === "user-dir" && /\/\.agents\/skills\//.test(path) && !copy.checkout) id = up("skills-cli");
  else id = { key: "", name, source: { kind: "local", box: copy.box, path } };
  return { ...id, key: sourceKey(id.source, name) };
}

/**
 * Who a new skill row belongs to: for sieun-pi's own skills the agent that holds the platform role (`platform`, from its record), which
 * maintains them, the agent whose own harness store holds an entry (`<slug>/<id>`, from ~/.pi/agent/agents/<slug>/harness), and the owner
 * for the rest. `platform` throws while no agent holds the role, so a new sieun-pi skill then fails its ingest or adopt with that line instead
 * of going to anyone.
 */
export function seedOwner(source: SkillSource, platform: () => string): SkillOwner {
  if (source.kind === "harness" && source.entryId.includes("/")) return { kind: "agent", id: `ag_${source.entryId.split("/")[0]}` };
  return source.kind === "git" && source.repo === "sieun-pi" ? { kind: "agent", id: platform() } : { kind: "owner" };
}

export const ownerText = (owner: SkillOwner): string => (owner.kind === "owner" ? "owner" : owner.id);
export const parseOwner = (text: string): SkillOwner => (text === "owner" ? { kind: "owner" } : { kind: "agent", id: text });

// Text comparison

/** A text over this many cells (two 5000-line files) counts as a whole replace: the LCS table takes 4 bytes a cell, so 100 MB. */
const DIFF_CELLS = 25_000_000;

/** The longest common subsequence of two line lists, after trimming their shared head and tail. */
function common(a: readonly string[], b: readonly string[]): number {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const xs = a.slice(pre, a.length - suf);
  const ys = b.slice(pre, b.length - suf);
  if (xs.length * ys.length > DIFF_CELLS) return pre + suf;
  let prev = new Uint32Array(ys.length + 1);
  let next = new Uint32Array(ys.length + 1);
  for (let i = xs.length - 1; i >= 0; i--) {
    for (let j = ys.length - 1; j >= 0; j--) next[j] = xs[i] === ys[j] ? prev[j + 1]! + 1 : Math.max(prev[j]!, next[j + 1]!);
    [prev, next] = [next, prev];
  }
  return pre + suf + prev[0]!;
}

const linesOf = (text: string): string[] => text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");

/** Lines added plus lines removed to turn `a` into `b`. */
export function changedLines(a: string, b: string): number {
  if (a === b) return 0;
  const x = linesOf(a);
  const y = linesOf(b);
  return x.length + y.length - 2 * common(x, y);
}

/** How alike two texts are, from 0 to 1: twice the shared lines over all lines, which difflib's ratio is for lines. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const x = linesOf(a);
  const y = linesOf(b);
  return x.length + y.length === 0 ? 1 : (2 * common(x, y)) / (x.length + y.length);
}

/** A cheap upper bound on `similarity` from the sets of distinct lines, so only plausible pairs pay for the LCS. */
export function lineOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (!a.size || !b.size) return 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const line of small) if (big.has(line)) shared++;
  return (2 * shared) / (a.size + b.size);
}

export const lineSet = (text: string): Set<string> => new Set(linesOf(text).map(line => line.trim()).filter(line => line.length > 2));

/** A SKILL.md without its frontmatter and its title line, the part a merge folds; each skill keeps its own name and description. */
export const skillBody = (text: string): string => text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").replace(/^\s*# .*\n/, "");

// Thresholds

/**
 * Two skills under different sources are near-duplicates at this line similarity or more. Over the same-name pairs of the 11-22 scan, the
 * five copies that only lag behind the skill they came from sat at 0.87 to 0.95, the five that grew into their own skills at 0.60 to 0.80,
 * and the 35 different skills that share a name under 0.5 (~/work/skills-core/near-duplicate.md).
 */
export const NEAR_DUPLICATE = 0.8;
/**
 * A checkout is stale when the origin head it knows is more than this many days newer than its own last commit. On 11-21 the 13 old clones
 * on the Mac were 37 or more days behind (skills-tree findings), metal's slack-green sat 8 days and 120 commits behind its own origin/main
 * with local edits, and the checkouts in daily use had commits from the same day.
 */
export const STALE_CHECKOUT_DAYS = 7;

/**
 * The working copies of each box, as `box:root`: for each repo, the box's own clone of a remote URL (where it has several, the one that
 * fetched last), and each linked worktree of that clone that sits in the same folder as it, as the Mac's ~/Documents/Github/auto-sns-demo
 * sits beside auto-sns-agent. Every other checkout of the repo on the box is a second copy somebody made: the repo copy guard refuses an
 * agent's `git worktree add` and local clone since 10-29, and the clones agents made before it sat under ~/code, ~/.sieun-pi-clones and
 * asa-wt.
 */
export function workingCopies(copies: readonly FactCopy[]): Set<string> {
  const time = (iso: string | null | undefined) => Date.parse(iso ?? "") || 0;
  const best = new Map<string, NonNullable<FactCopy["checkout"]>>();
  for (const c of copies) {
    const k = c.checkout;
    if (!k || k.linked !== false || !k.remote || !/^(?:[a-z+]+:\/\/|[\w.-]+@[\w.-]+:)/i.test(k.remote)) continue;
    const key = `${c.box}\u0000${repoName(k)}`;
    const cur = best.get(key);
    if (!cur || time(k.fetchedAt) > time(cur.fetchedAt) || (time(k.fetchedAt) === time(cur.fetchedAt) && time(k.headAt) > time(cur.headAt))) best.set(key, k);
  }
  const out = new Set([...best].map(([key, k]) => `${key.split("\u0000")[0]}:${k.root}`));
  const folder = (root: string) => root.slice(0, root.lastIndexOf("/"));
  for (const c of copies) {
    const k = c.checkout;
    if (k?.linked === true && k.mainRoot && out.has(`${c.box}:${k.mainRoot}`) && folder(k.root) === folder(k.mainRoot)) out.add(`${c.box}:${k.root}`);
  }
  return out;
}

/**
 * Marks each copy whose checkout is stale, which the page calls an old clone. A working copy (`workingCopies`) that fetched within the
 * window is judged against its own branch alone: it is stale when it lacks commits from its branch's upstream and that upstream's head
 * is more than the window newer, which a pull fixes, and never for how far the repo's default branch moved on or for a branch nobody
 * pushed. On 11-30 the Mac's one clone of slack-green sat on a pushed feature branch, level with it and 579 commits behind main, and its
 * auto-sns-demo worktree sat on a local branch of April, and both read as old clones with the owner's uncommitted files in them.
 * Any other checkout that tracks an upstream and fetched within the window is judged against its origin head (`git rev-list
 * HEAD..origin/HEAD`, else its upstream, and that head's time), so another box's newer clone never makes it stale. A checkout with no
 * upstream, or one that has not fetched in the window, knows no current origin head, so it is judged against the newest commit any checkout
 * of the same repo knows: the Mac's ~/code clones have either no upstream or one last fetched in June.
 */
export function staleCheckouts(copies: readonly FactCopy[], now = Date.now()): Set<FactCopy> {
  const window = STALE_CHECKOUT_DAYS * 86_400_000;
  const time = (iso: string | null | undefined) => Date.parse(iso ?? "") || 0;
  const fetched = (c: NonNullable<FactCopy["checkout"]>) => now - time(c.fetchedAt) <= window;
  const fresh = (c: NonNullable<FactCopy["checkout"]>) => c.upstreamAt !== null && fetched(c);
  const working = workingCopies(copies);
  const newest = new Map<string, number>();
  for (const c of copies) {
    if (!c.checkout) continue;
    const repo = repoName(c.checkout);
    newest.set(repo, Math.max(newest.get(repo) ?? 0, time(c.checkout.headAt), time(c.checkout.upstreamAt)));
  }
  const out = new Set<FactCopy>();
  for (const c of copies) {
    if (!c.checkout?.headAt) continue;
    const k = c.checkout;
    const head = time(k.headAt);
    const own = working.has(`${c.box}:${k.root}`) && fetched(k);
    const against = own ? ((k.ownBehind ?? 0) > 0 ? time(k.ownUpstreamAt) : head) : fresh(k) ? (k.behind > 0 ? time(k.upstreamAt) : head) : newest.get(repoName(k)) ?? head;
    if (against - head > window) out.add(c);
  }
  return out;
}

export function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function thresholds(ours: readonly { lines: number | null; bytes: number | null }[]): SkillThresholds {
  const medianBytes = Math.round(median(ours.flatMap(s => (s.bytes === null ? [] : [s.bytes]))));
  const medianLines = Math.round(median(ours.flatMap(s => (s.lines === null ? [] : [s.lines]))));
  return {
    medianBytes, medianLines, bloatBytes: BLOAT_BYTES, nearDuplicate: NEAR_DUPLICATE, staleCheckoutDays: STALE_CHECKOUT_DAYS,
    source: `Medians over the source text of our ${ours.length} skills (git and local, old clones left out) at this scan; bloat over ${BLOAT_BYTES.toLocaleString("en-US")} bytes, the longest a fresh agent read.`,
  };
}

// What a layout and `sw skills` read

export type SkillRecord = { id: string; name: string; owner: SkillOwner; source: SkillSource; createdAt: string };

export type InstallRecord = {
  id: string;
  skillId: string;
  box: string;
  path: string;
  mode: "link" | "copy";
  /** The link's target as readlink gives it, or the folder a copy is made from. */
  target: string;
  runtimes: SkillRuntime[];
  agent: string | null;
  /** The SKILL.md hash of a copy when it was placed or adopted, and its source's hash then. */
  appliedHash: string | null;
  sourceHash: string | null;
  /** The move whose step for this install still waits for its box. */
  pending: string | null;
};

/** One scanned copy with what the rules derived for it. */
export type CopyFact = FactCopy & { key: string; changedLines: number | null; stale: boolean };

export type BoxScan = { box: string; attemptedAt: string | null; ok: boolean; error: string | null; seconds: number | null; lastOkAt: string | null; since: string | null; settings: BoxSettings | null };

/** The canonical copy of each source key: this box first, then not in an old clone, not a release copy, then the newest commit or file. */
export function canonical(copies: readonly CopyFact[], localBox: string): Map<string, CopyFact> {
  const out = new Map<string, CopyFact>();
  const rank = (c: CopyFact): string => [
    c.box === localBox ? 0 : 1, c.stale ? 1 : 0, RUNTIME_COPY.test(c.path) || PIHOST_COPY.test(c.path) ? 1 : 0, c.exists ? 0 : 1,
    c.checkout?.headAt ?? c.mtime ?? "",
  ].join("|");
  for (const c of copies) {
    if (c.linkTarget !== null || !c.key) continue;
    const cur = out.get(c.key);
    if (!cur) out.set(c.key, c);
    else {
      const [a, b] = [rank(c), rank(cur)];
      const head = (r: string) => r.split("|").slice(0, 4).join("|");
      if (head(a) < head(b) || (head(a) === head(b) && a.split("|")[4]! > b.split("|")[4]!)) out.set(c.key, c);
    }
  }
  return out;
}

/** Which folders hold a copy at each source key's canonical place and which only point at it. */
export function roleOf(copy: CopyFact, skills: ReadonlyMap<string, SkillRecord>, installAt: ReadonlyMap<string, InstallRecord>, canon: ReadonlyMap<string, CopyFact>): CopyRole {
  if (installAt.has(`${copy.box}:${copy.path}`)) return "install";
  if (copy.linkTarget !== null) return "unowned";
  if (!skills.has(copy.key)) return "unowned";
  return canon.get(copy.key) === copy ? "source" : "checkout";
}

export const copyId = (c: { box: string; path: string }): string => `${c.box}:${c.path}`;

/** How an install matches the disk, from its box's last good scan. */
export function installState(install: InstallRecord, at: CopyFact | undefined, scan: BoxScan | undefined, sourceHash: string | null): InstallState {
  if (!scan?.lastOkAt) return { kind: "unknown", reason: `${install.box} has no good scan yet.` };
  if (!at) return { kind: "missing" };
  if (install.mode === "link") return sameLink(at.linkTarget, install.target) ? { kind: "ok" } : { kind: "wrong-link", target: at.linkTarget };
  if (at.hash !== install.appliedHash) return { kind: "changed", changedLines: at.changedLines ?? 0 };
  if (sourceHash !== null && install.sourceHash !== null && sourceHash !== install.sourceHash) return { kind: "behind", changedLines: at.changedLines ?? 0 };
  return { kind: "ok" };
}

/** The steps that make the disk match the installs: create what is missing, point a wrong link back, refresh a copy its source left behind. */
export function plan(installs: readonly InstallRecord[], states: ReadonlyMap<string, InstallState>): Omit<ApplyStep, "result" | "note">[] {
  const steps: Omit<ApplyStep, "result" | "note">[] = [];
  for (const install of installs) {
    if (install.pending) continue;
    const state = states.get(install.id);
    const step = state?.kind === "missing" ? "create" : state?.kind === "wrong-link" ? "relink" : state?.kind === "behind" ? "refresh" : null;
    if (step) steps.push({ installId: install.id, box: install.box, path: install.path, step });
  }
  return steps;
}

/**
 * The git skills whose folder left their repo's main branch: the scan saw a checkout of the repo on main or master that is not stale, and
 * no such checkout holds the skill. On 11-22 commit 5bbbb7f4 deleted skills/principle-make-operations-idempotent from sieun-pi, and its row
 * lived on with an old clone as its source and a Mac install that prime-sync had already unlinked, while `sw skills check` listed nothing.
 */
export function goneSkills(skills: readonly SkillRecord[], copies: readonly CopyFact[]): SkillRecord[] {
  const mains = new Map<string, Set<string>>();
  for (const c of copies) {
    if (!c.checkout || c.stale || (c.checkout.branch !== "main" && c.checkout.branch !== "master")) continue;
    const repo = repoName(c.checkout);
    mains.set(repo, (mains.get(repo) ?? new Set()).add(`${c.box}:${c.checkout.root}`));
  }
  return skills.filter(skill => {
    if (skill.source.kind !== "git") return false;
    const roots = mains.get(skill.source.repo);
    return !!roots && !copies.some(c => c.key === skill.id && c.linkTarget === null && c.checkout && roots.has(`${c.box}:${c.checkout.root}`));
  });
}

/**
 * The deep-section findings: each skill a git repo of ours holds whose source SKILL.md has `##` sections past the read length that its
 * first part never names. A fresh agent reads a long SKILL.md only through its first 6,000 to 9,000 characters (the measurements stand
 * beside READ_CHARS in scripts/skills-inventory.py), so a rule in such a section reaches nobody. A copy in a stale checkout is an old clone
 * no runtime loads, and one on a branch a linked worktree keeps is the owner's working copy (`onKeptBranch`). A file kept as its upstream
 * ships it is listed apart, since c226 forbids editing it. A package's skill and a local
 * folder no repo holds are left out: nobody of us commits their text, and on 11-30 the one local hit was ~/.codex/skills/gitbutler on the
 * Mac, which a tool installed.
 */
export function deepSections(copies: readonly CopyFact[], roles: ReadonlyMap<string, CopyRole>, skills: readonly SkillRecord[]): { ours: DeepSectionItem[]; asShipped: (DeepSectionItem & { upstream: string })[] } {
  const byId = new Map(skills.map(skill => [skill.id, skill]));
  const out: ReturnType<typeof deepSections> = { ours: [], asShipped: [] };
  for (const c of copies) {
    const skill = byId.get(c.key);
    if (!c.deepSections || !c.skillMd || c.stale || onKeptBranch(c) || roles.get(copyId(c)) !== "source" || skill?.source.kind !== "git") continue;
    const item: DeepSectionItem = {
      kind: "deep-section", copyId: copyId(c), skillId: skill.id, box: c.box, path: c.path, name: skill.name, owner: skill.owner, file: c.skillMd,
      readChars: c.deepSections.readChars, sections: c.deepSections.sections, commit: c.lastSha ?? null, fix: ["check"],
    };
    if (c.asShipped) out.asShipped.push({ ...item, upstream: c.asShipped });
    else out.ours.push(item);
  }
  return out;
}

/** A folder with no row that git tracks in another box's checkout: that checkout's branch holds it, and nobody adopts or removes it. */
export const onOtherBoxBranch = (c: CopyFact, localBox: string | null): boolean => localBox !== null && c.box !== localBox && c.checkout?.tracked === true;

/**
 * What `sw skills check` lists: folders with no row, rows whose git source is gone, installs the disk does not match, and our skills with a
 * deep section their first part never names.
 */
export function drift(copies: readonly CopyFact[], roles: ReadonlyMap<string, CopyRole>, installs: readonly InstallRecord[], states: ReadonlyMap<string, InstallState>, skills: readonly SkillRecord[], localBox: string | null = null): DriftItem[] {
  const items: DriftItem[] = [];
  for (const c of copies) {
    // A folder in a stale checkout is an old clone no runtime loads, so a skill its repo dropped leaves no drift behind in it.
    // A path git tracks in another box's checkout is that checkout's branch: a skill gets its row from the server's box, and a branch that
    // still holds a skill main dropped, as the Mac's slack-green held 18 on 11-30, loses it at its next merge.
    if (roles.get(copyId(c)) === "unowned" && !c.stale && !onOtherBoxBranch(c, localBox)) items.push({ kind: "unowned", copyId: copyId(c), box: c.box, path: c.path, name: c.name, fix: ["adopt", "remove"] });
  }
  const gone = goneSkills(skills, copies);
  for (const skill of gone) items.push({ kind: "gone", skillId: skill.id, name: skill.name, fix: ["remove"] });
  const goneIds = new Set(gone.map(skill => skill.id));
  for (const install of installs) {
    const state = states.get(install.id);
    if (!state || goneIds.has(install.skillId)) continue;
    const base = { installId: install.id, skillId: install.skillId, box: install.box, path: install.path };
    if (state.kind === "missing" || state.kind === "wrong-link" || state.kind === "behind") items.push({ kind: state.kind, ...base, fix: ["apply", "remove"] });
    else if (state.kind === "changed") items.push({ kind: "changed", ...base, changedLines: state.changedLines, fix: ["adopt", "remove"] });
  }
  items.push(...deepSections(copies, roles, skills).ours);
  return items;
}

// Verdicts

export type VerdictInput = {
  skills: readonly SkillRecord[];
  copies: readonly CopyFact[];
  canon: ReadonlyMap<string, CopyFact>;
  texts: ReadonlyMap<string, string>;
  usage: ReadonlyMap<string, FactUse>;
  usageCounted: boolean;
  limits: SkillThresholds;
  /** The skills with an install row, which some runtime reads. */
  installed: ReadonlySet<string>;
  /** The boxes whose last scan failed. Their copies are as the last good scan saw them, so none is called outdated against a source that moved since. */
  offline?: ReadonlySet<string>;
  /** Where each skill is listed on the box the threads run on (`listings` of its `sees`); without it every same-name pair counts as listed together. */
  listed?: ReadonlyMap<string, readonly Listing[]>;
};

/** Package copies the owner installed stay untouched (c226), so a rule only notes them and never proposes a removal or a merge. */
const isUpstream = (source: SkillSource): boolean => source.kind === "upstream";

/**
 * Whether the server can take a copy away by moving it into the review's trash, which `sw skills undo` puts back. A folder git tracks in a
 * live checkout is part of that repo: on the server's box its removal is a commit and push, and on the Mac it would leave the checkout
 * dirty, so only a person or an agent removes it. A copy in a stale checkout goes to the trash, since nobody pushes from that clone.
 */
export function trashable(c: CopyFact): boolean {
  return !c.checkout?.tracked || c.stale;
}

/**
 * Why a stale checkout keeps its copies, or null when it holds nothing uncommitted and no commit that a remote lacks, so taking a copy out
 * of it loses no work. A deleted tracked file is no work, since git still holds it. The owner asked on 11-25 that no Mac clone loses
 * unpushed work, read from `git status` and `git rev-list HEAD --not --remotes` (scripts/skills-inventory.py `local_work`).
 */
export function heldWork(c: CopyFact): string | null {
  const k = c.checkout;
  if (!k || k.dirty === null || k.unpushed === null) return "the scan did not say whether it holds uncommitted or unpushed work";
  const parts = [k.dirty ? `${k.dirty} uncommitted changes` : "", k.unpushed ? `${k.unpushed} unpushed commits` : ""].filter(Boolean);
  return parts.length ? `it holds ${parts.join(" and ")}` : null;
}

/**
 * The folders in stale checkouts that no skill row covers and that hold no work (`heldWork`), which the server removes after a scan as it
 * does a stale-clone verdict's copy. A verdict hangs on a skill row, so such a folder got none: on 11-30 a sieun-pi worktree of 10-18 still
 * held 12 skills that main had deleted on 11-23, five days after the server took the worktree's other 21 folders.
 */
export function staleOrphans(copies: readonly CopyFact[], roles: ReadonlyMap<string, CopyRole>): CopyFact[] {
  return copies.filter(c => c.stale && c.linkTarget === null && roles.get(copyId(c)) === "unowned" && heldWork(c) === null);
}

/**
 * A folder git tracks in a checkout that is not stale holds what its branch holds, so a text that differs from the source is a branch
 * difference that a merge or a land moves, and no copy fell behind: on 11-30 the Mac's app repo on dev/sieun-mac differed from us-metal02's
 * dev/sieun in 8 skills by 2 to 25 lines, each a commit one branch had not merged yet. The scanner's `behind` counts commits against the
 * repo's default branch, 2,080 for that checkout, so it says nothing about the checkout's own branch. A checkout that stops moving turns
 * stale after `STALE_CHECKOUT_DAYS`, which is the rule that speaks for it then.
 */
export function onItsBranch(c: CopyFact): boolean {
  return c.checkout?.tracked === true && !c.stale;
}

/**
 * A folder git tracks in a linked worktree holds a branch its clone keeps beside itself. A skill whose source is such a folder left the
 * repo's working branch and lives on in that branch alone, so a fix to its text is a commit to the owner's working copy, which is not
 * ours to change. On 12-01 the Mac's auto-sns-demo worktree (branch demo, last commit in April) stopped reading as an old clone, and its
 * skills then read 4 bloated and 6 with missing paths, with 13 deep-section items in `sw skills check`.
 */
export function onKeptBranch(c: CopyFact): boolean {
  return c.checkout?.linked === true && c.checkout.tracked === true;
}

/** Where a thread kind lists a skill: everywhere (`repo` null), or only in threads whose folder is `repo`. */
export type Listing = { kind: ThreadKind; repo: string | null };

/** The listings of a skill from its `sees` rows; a hidden row lists it nowhere. */
export function listings(sights: readonly SkillSight[]): Listing[] {
  return sights.flatMap(s => (s.how === "hidden" ? [] : [{ kind: s.kind, repo: s.how === "cwd" ? s.repo : null }]));
}

/** Whether one thread can list both skills: the same kind lists each, in every folder or in the same repo. */
export function listedTogether(a: readonly Listing[], b: readonly Listing[]): boolean {
  return a.some(x => b.some(y => x.kind === y.kind && (x.repo === null || y.repo === null || x.repo === y.repo)));
}

/**
 * The rule verdicts of every skill, by skill id. A verdict with `auto` is one the server carries out itself after each scan
 * (`SkillsDb.autoAct`) through the `sw skills remove` path, since the owner approved removing obvious slop and duplicates without asking
 * (ch_5d452546 p6, msg mwqw0mfo). Those are:
 * - a dead link,
 * - a byte-identical second folder of the same source on the same box, keeping the canonical copy,
 * - a copy in a stale checkout that holds no uncommitted or unpushed work (`heldWork`),
 * - a skill under another source whose text adds no line to the skill it matches (a clear merge), and
 * - a skill no session used in 30 days that no runtime reads.
 * Each also needs every folder it removes to be `trashable`. Package skills the owner installed are never removed (c226).
 *
 * An unclear merge, near-same text where each side has lines the other lacks, stays a `merge` proposal for the skills review, with the skill
 * the rule keeps as its pick. A copy of our own skill outside git whose text differs from its source is outdated; a tracked copy in a live
 * checkout holds its branch (`onItsBranch`), and a package's folder at another version on another box is the vendor's to update (c226), so
 * neither gets a verdict. A source over the bloat bytes is bloated. Both are notes. A skill no session used in 30 days that some runtime reads gets "weak description, review", never a removal, since the owner said
 * on 11-22 a skill may go unused because its description is weak (msg mwqw0mfo).
 */
export function verdicts(input: VerdictInput): Map<string, SkillVerdictRow[]> {
  const out = new Map<string, SkillVerdictRow[]>();
  const add = (skill: string, row: SkillVerdictRow, auto = false) => out.set(skill, [...(out.get(skill) ?? []), auto ? { ...row, auto: true } : row]);
  const byId = new Map(input.skills.map(s => [s.id, s]));
  const real = input.copies.filter(c => c.linkTarget === null && byId.has(c.key));
  const copiesOf = new Map<string, CopyFact[]>();
  for (const c of input.copies) copiesOf.set(c.key, [...(copiesOf.get(c.key) ?? []), c]);
  const canTrash = (c: CopyFact) => trashable(c);
  // A whole skill goes only when no folder of it sits in a stale clone: `sw skills remove` of a skill leaves a stale source in place and
  // drops the row, so its folders there would lose their row while a clone with unpushed work keeps them. The stale-clone rule takes those.
  const wholeSkill = (folders: readonly CopyFact[]) => folders.length > 0 && folders.every(c => !c.stale && trashable(c));
  for (const c of input.copies) {
    if (c.linkTarget !== null && !c.exists) {
      const skill = byId.has(c.key) ? c.key : null;
      if (skill) add(skill, { rule: "broken", action: "remove", detail: `The link points at ${c.linkTarget}, which is gone.`, copyId: copyId(c), other: null }, canTrash(c));
    }
    // A package's skill that names a path its package never shipped is the vendor's text (c226): on 11-30 nine of the twelve dead-path
    // notes were on posthog, vercel and superpowers plugin folders and Codex's own skill-creator, which nobody of us edits.
    // A text on a branch a linked worktree keeps is the owner's working copy (`onKeptBranch`).
    if (c.deadRefs.length && byId.has(c.key) && input.canon.get(c.key) === c && !isUpstream(byId.get(c.key)!.source) && !onKeptBranch(c)) {
      add(c.key, { rule: "broken", action: "note", detail: `Names ${c.deadRefs.length} missing paths, such as ${c.deadRefs[0]}.`, copyId: copyId(c), other: null });
    }
  }
  for (const skill of input.skills) {
    // A row with no folder, link or install left on any box names nothing. On 11-25 37 such rows, kept after the dead links that were their
    // last installs went, each asked for a description review.
    if (!copiesOf.has(skill.id) && !input.installed.has(skill.id) && !isUpstream(skill.source)) {
      add(skill.id, { rule: "broken", action: "remove", detail: "No folder, link or install of it is left on any box, so the server drops its row.", copyId: null, other: null }, true);
      continue;
    }
    const canon = input.canon.get(skill.id);
    const copies = real.filter(c => c.key === skill.id);
    for (const c of copies) {
      if (c.stale) {
        const behind = c.checkout?.behind ? `, ${c.checkout.behind} commits behind its upstream` : "";
        const where = `Sits in a stale checkout at ${c.checkout?.root ?? c.root}, last commit ${c.checkout?.headAt?.slice(0, 10) ?? "unknown"}${behind}`;
        const held = isUpstream(skill.source) ? "it is a package's copy" : heldWork(c);
        const other = c === canon ? null : canon ? copyId(canon) : null;
        if (held === null) add(skill.id, { rule: "stale-clone", action: "remove", detail: `${where}. Nothing there is uncommitted or unpushed, so the server removes it.`, copyId: copyId(c), other }, true);
        else add(skill.id, { rule: "stale-clone", action: "note", detail: `${where}. It stays, because ${held}.`, copyId: copyId(c), other });
      } else if (c !== canon && canon && c.hash && canon.hash && c.hash !== canon.hash && !isUpstream(skill.source) && !onItsBranch(c) && !input.offline?.has(c.box)) {
        add(skill.id, { rule: "outdated", action: "note", detail: `${c.changedLines ?? "Some"} lines differ from the source ${copyId(canon)}.`, copyId: copyId(c), other: copyId(canon) });
      }
    }
    for (const x of extraCopies(copies, canon)) {
      if (x.why !== "same-text") continue;
      if (isUpstream(skill.source) && !(skill.source.kind === "upstream" && skill.source.package === "claude.ai")) {
        add(skill.id, { rule: "upstream-match", action: "note", detail: `The package keeps a second folder of ${skill.name} with the same text in its own cache on ${x.copy.box}; it is not ours to remove.`, copyId: copyId(x.copy), other: copyId(x.kept) });
        continue;
      }
      add(skill.id, { rule: "duplicate", action: "remove", detail: `A second folder of ${skill.name} on ${x.copy.box} with the same text; ${copyId(x.kept)} stays.`, copyId: copyId(x.copy), other: copyId(x.kept) }, canTrash(x.copy));
    }
    if (canon?.bytes != null && canon.bytes > input.limits.bloatBytes && !isUpstream(skill.source) && !onKeptBranch(canon)) {
      const ratio = input.limits.medianBytes ? canon.bytes / input.limits.medianBytes : 0;
      add(skill.id, { rule: "bloated", action: "note", detail: `${canon.bytes.toLocaleString("en-US")} bytes, over the ${input.limits.bloatBytes.toLocaleString("en-US")} a fresh agent reads and ${ratio.toFixed(1)}x the median of our skills (${input.limits.medianBytes.toLocaleString("en-US")} bytes).`, copyId: copyId(canon), other: null });
    }
    const use = input.usage.get(skill.name);
    if (input.usageCounted && !(use && use.uses30d > 0) && skill.source.kind !== "harness") {
      const mine = copiesOf.get(skill.id) ?? [];
      const read = input.installed.has(skill.id) || mine.some(c => c.runtimes.length > 0);
      if (isUpstream(skill.source)) add(skill.id, { rule: "unused", action: "note", detail: "No session opened or called it in 30 days.", copyId: null, other: null });
      else if (!read && wholeSkill(mine)) {
        add(skill.id, { rule: "unused", action: "remove", detail: "No session opened or called it in 30 days, and no runtime reads any folder of it, so the server removes it.", copyId: null, other: null }, true);
      } else add(skill.id, { rule: "unused", action: "review-description", detail: "No session opened or called it in 30 days; its description may be too weak for agents to pick it, so review it before any removal.", copyId: null, other: null });
    }
  }
  // A skill whose best folder sits in a stale clone is a skill its repo dropped, and the stale-clone rule already speaks for each folder.
  // Paired, it asked to merge or remove one dead copy against another: on 11-25 the 13 duplicate and near-duplicate removes and merges
  // all paired old auto-sns-agent clones with slack-green's stale checkout, whose main had dropped those skills too.
  const canons = input.skills.flatMap(s => {
    const c = input.canon.get(s.id);
    const text = c && !c.stale ? input.texts.get(c.hash ?? "") : undefined;
    return c && text !== undefined && c.hash ? [{ skill: s, copy: c, text, lines: lineSet(text) }] : [];
  });
  for (let i = 0; i < canons.length; i++) {
    for (let j = i + 1; j < canons.length; j++) {
      const a = canons[i]!;
      const b = canons[j]!;
      const sameName = a.skill.name === b.skill.name;
      const same = a.copy.hash === b.copy.hash;
      if (!same && !sameName && lineOverlap(a.lines, b.lines) < input.limits.nearDuplicate) continue;
      const score = same ? 1 : similarity(a.text, b.text);
      const pair = [[a, b], [b, a]] as const;
      if (score >= input.limits.nearDuplicate) {
        const [keep, extra] = keepFirst(a, b);
        const match = same ? `the same text as ${keep.skill.id}` : `${Math.round(score * 100)}% of its lines match ${keep.skill.id}`;
        if (isUpstream(keep.skill.source) && isUpstream(extra.skill.source)) {
          add(extra.skill.id, { rule: "upstream-match", action: "note", detail: `Two upstream packages ship it: ${match}. Neither is ours to merge or remove.`, copyId: copyId(extra.copy), other: keep.skill.id });
          continue;
        }
        const rule = same ? "duplicate" : "near-duplicate";
        const detail = `${match[0]!.toUpperCase()}${match.slice(1)}.`;
        if (isUpstream(keep.skill.source)) {
          add(extra.skill.id, { rule, action: "note", detail, copyId: copyId(extra.copy), other: keep.skill.id });
          continue;
        }
        const keepBody = lineSet(skillBody(keep.text));
        const adds = same ? [] : [...lineSet(skillBody(extra.text))].filter(line => !keepBody.has(line));
        if (!adds.length) {
          // A clear merge: the kept skill already says every line, so the merge is removing this one. The server does it when each runtime
          // that reads this one outside a repo also reads the kept one on that box, under the same name, so no thread loses the skill.
          const folders = copiesOf.get(extra.skill.id) ?? [];
          const unread = !input.installed.has(extra.skill.id) && folders.every(c => !c.runtimes.length);
          const keptReads = new Set((copiesOf.get(keep.skill.id) ?? []).filter(c => c.exists && !c.checkout).flatMap(c => c.runtimes.map(r => `${c.box}:${r}`)));
          const covered = folders.filter(c => !c.checkout).every(c => c.runtimes.every(r => keptReads.has(`${c.box}:${r}`)));
          const auto = !isUpstream(extra.skill.source) && wholeSkill(folders) && (unread || (sameName && covered));
          add(extra.skill.id, {
            rule, action: "remove", copyId: copyId(extra.copy), other: keep.skill.id,
            detail: `${detail} It adds no line ${keep.skill.id} lacks, so ${auto ? "the server removes it" : "removing it leaves one skill; it needs a commit or an install move, so remove it with sw skills remove"}.`,
          }, auto);
          continue;
        }
        add(extra.skill.id, {
          rule, action: "merge", copyId: copyId(extra.copy), other: keep.skill.id,
          detail: `${detail} Pick: keep ${keep.skill.id} and fold in the ${adds.length} ${adds.length === 1 ? "line" : "lines"} only this one has, such as "${adds[0]!.slice(0, 80)}".`,
        });
      } else if (sameName && (!input.listed || listedTogether(input.listed.get(a.skill.id) ?? [], input.listed.get(b.skill.id) ?? []))) {
        // Two skills of one name clash only where one thread can list both, since that is when a loader drops one. On 11-30 all 19 skills
        // with this verdict were pairs no thread lists together: claude.ai's pdf and Codex's, a test repo's stubs and the app repo's
        // skills, and sieun-pi's websearch with Prime's bundled one, which the bundledSkills setting turns off.
        for (const [x, y] of pair) add(x.skill.id, { rule: "name-clash", action: "note", detail: `${y.skill.id} has the same name and different text (${Math.round(score * 100)}% of lines match).`, copyId: null, other: y.skill.id });
      }
    }
  }
  return out;
}

/**
 * Of two skills with the same or near-same text, the canonical one, which carries no verdict: an upstream package the owner installed
 * (c226), then a git source over a loose folder, the newer SKILL.md, then the shorter path.
 */
function keepFirst<T extends { skill: SkillRecord; copy: CopyFact }>(a: T, b: T): [T, T] {
  const rank = (x: T) => [isUpstream(x.skill.source) ? 1 : 0, x.skill.source.kind === "git" ? 1 : 0, Date.parse(x.copy.mtime ?? "") || 0, -x.copy.path.length];
  const [ra, rb] = [rank(a), rank(b)];
  for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i]! > rb[i]! ? [a, b] : [b, a];
  return a.skill.id < b.skill.id ? [a, b] : [b, a];
}

/** A second real folder of one skill on one box, and the folder on that box that stays. */
export type ExtraCopy = { copy: CopyFact; kept: CopyFact; why: "same-text" | "other-text" | "stale-clone" };

/**
 * The extra copies of one skill: on each box, every real folder of the skill beyond the one that stays there, which is the canonical copy
 * on its box, else the freshest. A link is an install, and a sieun-pi runtime or pi-host release folder is that release's own copy, so
 * neither is extra; one folder per box is never extra either, such as the same Prime release on metal and on the Mac.
 */
export function extraCopies(copies: readonly CopyFact[], canon: CopyFact | undefined): ExtraCopy[] {
  const out: ExtraCopy[] = [];
  const byBox = new Map<string, CopyFact[]>();
  for (const c of copies) {
    if (c.linkTarget !== null || !c.exists || RUNTIME_COPY.test(c.path) || PIHOST_COPY.test(c.path)) continue;
    byBox.set(c.box, [...(byBox.get(c.box) ?? []), c]);
  }
  for (const here of byBox.values()) {
    if (here.length < 2) continue;
    const rank = (c: CopyFact) => [c === canon ? 1 : 0, c.stale ? 0 : 1, c.checkout?.tracked ? 1 : 0, Date.parse(c.mtime ?? "") || 0, -c.path.length];
    const kept = here.reduce((best, c) => {
      const [x, y] = [rank(c), rank(best)];
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! > y[i]! ? c : best;
      return best;
    });
    for (const c of here) if (c !== kept) out.push({ copy: c, kept, why: c.stale ? "stale-clone" : c.hash !== null && c.hash === kept.hash ? "same-text" : "other-text" });
  }
  return out;
}

// Who sees a skill

const SW_KINDS: readonly ThreadKind[] = ["sw-comm", "sw-work", "sw-job", "sw-subagent", "sw-duty"];
const PRIME_KINDS: readonly ThreadKind[] = ["prime-chat", "prime-job", "prime-subagent", "prime-duty"];
/**
 * Which of pi-host's two skill lists a sw factory thread kind reads: a room or DM thread's root reads the comm list, and every other
 * thread the work list (`prime-prompt.ts` passes `comm` for a comm root and `work` otherwise, at any depth).
 */
export const swListKind = (kind: ThreadKind): ListKind => (kind === "sw-comm" ? "comm" : "work");
/** Prime drops `refine` below depth 0, while pi-host passes it at every depth (skills-load findings, agent-session.js:8900). */
const ROOT_ONLY = new Set(["refine"]);

/** Whether Prime's `skills` setting turns this folder off, such as `-../../.agents/skills/find-skills` or `-prime-intellect/SKILL.md`. */
function primeExcluded(copy: CopyFact, settings: BoxSettings | null): boolean {
  const dir = basename(copy.path);
  return (settings?.primeSkills ?? []).some(entry => {
    if (!entry.startsWith("-") && !entry.startsWith("!")) return false;
    const parts = entry.slice(1).replace(/\/SKILL\.md$/, "").split("/").filter(p => p && p !== ".." && p !== ".");
    return parts.at(-1) === dir || parts.at(-1) === "**";
  });
}

/** The repo whose own settings hide its `.agents/skills` from Prime, as auto-sns-agent's `!../../.agents/skills/**` does. */
function repoHides(copy: CopyFact, settings: BoxSettings | null): boolean {
  const repo = copy.checkout?.root;
  if (!repo) return false;
  return (settings?.repos[repo] ?? []).some(entry => (entry.startsWith("!") || entry.startsWith("-")) && entry.includes(".agents/skills"));
}

/**
 * How each thread kind sees a skill, from the copies on the box the threads run on: the folders each runtime reads (Prime and pi-host read
 * ~/.prime/agent/skills, ~/.agents/skills, the bundled release and a repo's .agents/skills when the cwd is that repo; Claude Code reads
 * ~/.claude/skills, enabled plugins and a repo's .claude/skills; Codex reads ~/.codex/skills, ~/.agents/skills and a repo's .agents/skills),
 * then the filters: disable-model-invocation, Prime's `skills` and `bundledSkills` settings, a repo's own Prime settings and Prime's depth
 * rule for refine (~/work/skills-tab/skills-load/findings.md). `inlined` names the skill pi-host puts in full in every sw factory thread.
 */
export function sees(name: string, copies: readonly CopyFact[], settings: BoxSettings | null, inlined: string | null = null): SkillSight[] {
  const out = new Map<ThreadKind, SkillSight>();
  const hidden = new Map<ThreadKind, string>();
  const give = (kind: ThreadKind, sight: SkillSight) => {
    const cur = out.get(kind);
    if (cur?.how === "inlined") return;
    if (!cur || cur.how === "cwd" || (cur.how === "listed" && sight.how === "imported")) out.set(kind, sight);
  };
  for (const c of copies) {
    if (!c.exists) continue;
    const id = copyId(c);
    const root = c.root;
    const inPrime = c.source === "prime-links" || c.source === "prime-release" || (c.source === "user-dir" && root.endsWith("/.agents/skills"));
    if (inPrime) {
      const why = c.dmi ? "disable-model-invocation hides it from the skill list"
        : c.source === "prime-release" && settings?.primeBundledSkills[c.name] === false ? "Prime's bundledSkills setting turns the bundled copy off"
          : primeExcluded(c, settings) ? "Prime's skills setting turns it off" : null;
      for (const kind of [...SW_KINDS, ...PRIME_KINDS]) {
        if (why) hidden.set(kind, why);
        else if (ROOT_ONLY.has(name) && (kind === "prime-job" || kind === "prime-subagent")) hidden.set(kind, "Prime lists it only at depth 0");
        else if (inlined === name && SW_KINDS.includes(kind)) out.set(kind, { kind, how: "inlined", copyId: id });
        else give(kind, { kind, how: c.pythonImport ? "imported" : "listed", copyId: id });
      }
    }
    if (root.endsWith("/.claude/skills") || /\/\.claude\/skills\//.test(c.path) && !c.checkout) give("claude", { kind: "claude", how: "listed", copyId: id });
    if (c.source === "claude-plugin") {
      const m = PLUGIN.exec(c.realPath);
      if (m && settings?.claudeEnabledPlugins[`${m[3]}@${m[2]}`]) give("claude", { kind: "claude", how: "listed", copyId: id });
      else hidden.set("claude", "its Claude Code plugin is off");
    }
    if (root.endsWith("/.codex/skills") || (c.source === "user-dir" && root.endsWith("/.agents/skills"))) give("codex", { kind: "codex", how: "listed", copyId: id });
    if (c.source.startsWith("repo:") && c.checkout) {
      const repo = basename(c.checkout.root);
      if (root.includes("/.agents/skills")) {
        give("codex", { kind: "codex", how: "cwd", repo, copyId: id });
        if (repoHides(c, settings)) for (const kind of [...SW_KINDS, ...PRIME_KINDS]) hidden.set(kind, `${repo}'s .prime/agent/settings.json hides its .agents/skills`);
        else if (!c.dmi) for (const kind of [...SW_KINDS, ...PRIME_KINDS]) give(kind, { kind, how: "cwd", repo, copyId: id });
      }
      if (root.includes("/.claude/skills")) give("claude", { kind: "claude", how: "cwd", repo, copyId: id });
      if (root.includes("/.codex/skills")) give("codex", { kind: "codex", how: "cwd", repo, copyId: id });
    }
  }
  // pi-host lists a loaded skill in a thread's prompt only when the thread's kind lists it (`listedSkills`, the one source of both lists).
  for (const kind of SW_KINDS) {
    const cur = out.get(kind);
    if (!cur || cur.how === "inlined" || cur.how === "hidden") continue;
    const list = swListKind(kind);
    if (listedSkills([{ name }], list).length > 0) continue;
    out.delete(kind);
    hidden.set(kind, (list === "comm" ? `a room or DM thread lists only ${COMM_LISTED.size} skills, and this is not one` : "work threads, jobs and duty jobs leave it off their list")
      + ` (${list === "comm" ? "COMM_LISTED" : "WORK_UNLISTED"} in pi-host's skill-lists.ts)` + (cur.how === "imported" ? "; its Python module is still pre-imported" : ""));
  }
  return THREAD_KINDS.map(kind => out.get(kind) ?? { kind, how: "hidden", why: hidden.get(kind) ?? HIDDEN_NO_FOLDER });
}

// The folder tree

/** Each box's scanned roots as a tree of folders under the home folder, with the copies and links under each. */
export function tree(copies: readonly CopyFact[]): SkillTreeNode[] {
  type Node = { name: string; path: string; copies: number; links: number; loadedBy: Set<SkillRuntime>; children: Map<string, Node> };
  const top: Node = { name: "", path: "", copies: 0, links: 0, loadedBy: new Set(), children: new Map() };
  for (const c of copies) {
    const parts = c.root.split("/").filter(Boolean);
    let node = top;
    let path = "";
    for (const part of parts) {
      path += `/${part}`;
      let child = node.children.get(part);
      if (!child) node.children.set(part, (child = { name: part, path, copies: 0, links: 0, loadedBy: new Set(), children: new Map() }));
      node = child;
      if (c.linkTarget === null) node.copies++;
      else node.links++;
      for (const r of c.runtimes) node.loadedBy.add(r);
    }
  }
  const fold = (node: Node): SkillTreeNode => {
    let at = node;
    let name = node.name;
    while (at.children.size === 1) {
      const only = [...at.children.values()][0]!;
      if (only.copies !== at.copies || only.links !== at.links) break;
      at = only;
      name = `${name}/${only.name}`;
    }
    return { name, path: at.path, copies: node.copies, links: node.links, loadedBy: [...node.loadedBy].sort(), children: [...at.children.values()].map(fold).sort((a, b) => a.name.localeCompare(b.name)) };
  };
  return [...top.children.values()].map(fold);
}
