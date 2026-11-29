/**
 * The two duties every sw factory agent has from its start (c249). The owner, #sw-factory-build p234 (msg mwwklmfk, 11-26): "ALL THREADS
 * SHOULD COMMONLY have 2 duties that - every 3 hour push completing tasks in the TODO board - every day checks their area of responsiblity
 * and proactively (as an actual person would) watch and maintain dashboards, identify issues, act on issues, clean up (so product and codebase
 * is always state-of-the-art) and self-improve: llm-wiki, agent file update & stale 쳐내고, common user frustration point들 반복하지 않도록".
 *
 * The 3-hourly board push is the check-in, which already pushes every open goal and step to done (boards.ts `DEFAULT_CHECK_IN_MS`), so it
 * is no second duty. The daily review is the stored duty "Area review", which `App.createAgent` sets on each new agent, paused on a walk's
 * test agent so no throwaway agent starts a daily job. Its precheck, scripts/duties/area-review.ts, runs with plain node from the agent's
 * own project folder, so the duty job works there.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const AREA_REVIEW_NAME = "Area review";
export const BOARD_PUSH_EVERY_MS = 180 * 60_000;

export const COMMON_DUTIES_WORDS = "messy as fuck. 이걸 그냥 한번만 정리하라는게 아니라, ALL THREADS SHOULD COMMONLY have 2 duties that \n" +
  "- every 3 hour push completing tasks in the TODO board\n" +
  "- every day checks their area of responsiblity and proactively  (as an actual person would) watch and maintain dashboards, identify issues, act on issues, " +
  "clean up (so product and codebase is always state-of-the-art) and self-improve: llm-wiki, agent file update & stale 쳐내고, common user frustration point들 반복하지 않도록\n" +
  "(#sw-factory-build p234, 11-26, msg mwwklmfk, c249)";

/** The apps/chat folder through the release's `current` link, so a stored precheck path outlives the release folder a later release prunes. */
export function liveAppDir(dir = resolve(import.meta.dirname, "..")): string {
  const match = /^(.*\/sieun-pi-apps-chat)\/release-[^/]+(\/.*)?$/.exec(dir);
  if (!match) return dir;
  const live = `${match[1]}/current${match[2] ?? ""}`;
  return existsSync(live) ? live : dir;
}

/**
 * The folder on the chat host where an agent's duty precheck and duty job run: both run on this box, since `startDutyJob` makes the job's
 * thread with no box. A Mac path such as `/Users/<user>/Documents/Github/auto-sns-agent` maps to the same path under this box's home, the
 * copy the agent's other duties on this box use; on 11-26 the backfill gave vent, a us-metal02 agent with a Mac home, that Mac path. A
 * folder with no copy here falls back to the apps/chat folder.
 */
export function hostCwd(cwd: string | undefined, appDir: string, home = homedir()): string {
  const here = cwd ? hostFolder(cwd, home) : undefined;
  return here === undefined ? appDir : here === cwd ? realpathSync(cwd) : here;
}

/** The folder on this box that is the agent folder `cwd`: its copy under this box's home for a Mac path, itself when it exists here, else none. */
export function hostFolder(cwd: string, home = homedir()): string | undefined {
  const mac = /^\/Users\/[^/]+\/(.+)$/.exec(cwd);
  if (mac && existsSync(join(home, mac[1]!))) return join(home, mac[1]!);
  return existsSync(cwd) ? cwd : undefined;
}

/**
 * The review's line on memory cleanup. On 11-27 and 11-28 seo's review merged and shortened its Google cookies rule and dropped why (Google
 * revokes copied cookies and signs the owner out), and search product, misc. lost a fact the same way; d3 flagged each loss.
 */
export const MEMORY_KEEP = "When you merge, rewrite or shorten a memory entry, keep each rule's reason and its source (the owner's post or message id), " +
  "and delete an entry only when its fact is wrong or no longer true.";

/** A stored duty as far as `areaReviewUpdate` reads it. */
export interface StoredDuty { name: string; onMiss?: string; precheck: { command: string[]; cwd: string; timeoutMs?: number } }
const DEFINITION_FIELDS = ["name", "ownerWords", "goal", "metrics", "readings", "precheck", "onMiss", "boardGoal", "firingCall"] as const;

/**
 * What a create, backfill or rerun sets for an agent's "Area review": the default when the agent has none, and for one it has, matched by
 * name, the same definition with its precheck cwd moved to the folder `hostCwd` picks and `MEMORY_KEEP` added to its onMiss if missing,
 * or null when both are already right. An
 * agent's own review keeps its precheck, prompt and schedule: on 11-26 API portal gave its d7 its own precheck,
 * scripts/duties/portal-area-review.ts, which runs the shared one and adds the portal's readings (sieun-pi 42b2a65e9).
 */
export function areaReviewUpdate(existing: StoredDuty | undefined, agentId: string, cwd: string | undefined, appDir = liveAppDir(), home = homedir()): Record<string, unknown> | null {
  if (!existing) return areaReviewDuty(agentId, cwd, appDir, home);
  const want = hostCwd(existing.precheck.cwd, appDir, home);
  const onMiss = existing.onMiss?.includes(MEMORY_KEEP) ? existing.onMiss : [existing.onMiss, MEMORY_KEEP].filter(Boolean).join(" ");
  if (want === existing.precheck.cwd && onMiss === existing.onMiss) return null;
  const fields = existing as unknown as Record<string, unknown>;
  const definition = Object.fromEntries(DEFINITION_FIELDS.filter(field => fields[field] !== undefined).map(field => [field, fields[field]]));
  return { ...definition, precheck: { ...existing.precheck, cwd: want }, onMiss };
}

/** The "Area review" duty of agent `agentId`, whose project folder is `cwd` on the agent's own box (`hostCwd` picks the folder here). */
export function areaReviewDuty(agentId: string, cwd: string | undefined, appDir = liveAppDir(), home = homedir()): Record<string, unknown> {
  return {
    name: AREA_REVIEW_NAME,
    ownerWords: COMMON_DUTIES_WORDS,
    goal: "Each day the agent reviews its whole area the way the person who owns it would: it opens the dashboards and the live product its brief and memory name, " +
      "finds issues and acts on them (a fix it lands, or a board step with a job), cleans up the product and code it owns, and improves itself: " +
      "it updates its llm-wiki pages, agent files and memory, prunes what is stale, and saves each owner correction and frustration so it never repeats.",
    metrics: [
      { key: "corrections_unsaved", label: "Owner corrections in force from this agent's rooms that its memory names nowhere", op: "<=", target: 0, unit: " corrections", headline: true },
    ],
    readings: [
      { key: "owner_posts_24h", label: "Owner posts to this agent in the last 24 h", unit: " posts" },
      { key: "wiki_pages_touched_24h", label: "Pages in the agent's folder changed in the last 24 h", unit: " pages" },
      { key: "memory_changed_24h", label: "Memory entries changed in the last 24 h", unit: " entries" },
    ],
    precheck: {
      command: ["node", join(appDir, "scripts/duties/area-review.ts"), "--agent", agentId],
      cwd: hostCwd(cwd, appDir, home),
      timeoutMs: 60_000,
    },
    onMiss: "Do the review in the area_review item first, in this order: read the brief, memory and working memory for the area, open its dashboards and live product, " +
      "fix or file each issue you find, and clean up stale code, pages and memory. For each correction_unsaved, save the rule to memory with its id and change what let it happen. " +
      `Read each owner_post for a frustration or an ask that is still open, and act on it. ${MEMORY_KEEP}`,
  };
}
