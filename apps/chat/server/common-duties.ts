/**
 * The two duties every sw factory agent has from its start (c249). The owner, #sw-factory-build p234 (msg mwwklmfk, 11-26): "ALL THREADS
 * SHOULD COMMONLY have 2 duties that - every 3 hour push completing tasks in the TODO board - every day checks their area of responsiblity
 * and proactively (as an actual person would) watch and maintain dashboards, identify issues, act on issues, clean up (so product and codebase
 * is always state-of-the-art) and self-improve: llm-wiki, agent file update & stale 쳐내고, common user frustration point들 반복하지 않도록".
 *
 * The 3-hourly board push is the check-in, which already pushes every open goal and step to done (boards.ts `DEFAULT_CHECK_IN_MS`), so it
 * is no second duty. The daily review is the stored duty "Area review", which `App.createAgent` sets on each new agent, paused on a walk's
 * test agent so no throwaway agent starts a daily job. Its helper is scripts/duties/area-review.ts of the live release.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const AREA_REVIEW_NAME = "Area review";
export const BOARD_PUSH_EVERY_MS = 180 * 60_000;

export const COMMON_DUTIES_WORDS = "messy as fuck. 이걸 그냥 한번만 정리하라는게 아니라, ALL THREADS SHOULD COMMONLY have 2 duties that \n" +
  "- every 3 hour push completing tasks in the TODO board\n" +
  "- every day checks their area of responsiblity and proactively  (as an actual person would) watch and maintain dashboards, identify issues, act on issues, " +
  "clean up (so product and codebase is always state-of-the-art) and self-improve: llm-wiki, agent file update & stale 쳐내고, common user frustration point들 반복하지 않도록\n" +
  "(#sw-factory-build p234, 11-26, msg mwwklmfk, c249)";

/** The apps/chat folder through the release's `current` link, so a stored helper path outlives the release folder a later release prunes. */
export function liveAppDir(dir = resolve(import.meta.dirname, "..")): string {
  const match = /^(.*\/sieun-pi-apps-chat)\/release-[^/]+(\/.*)?$/.exec(dir);
  if (!match) return dir;
  const live = `${match[1]}/current${match[2] ?? ""}`;
  return existsSync(live) ? live : dir;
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

/** The "Area review" duty of agent `agentId`, as a `set` takes it: his words, what the review is, and the helper that reads the agent's day. */
export function areaReviewDuty(agentId: string, appDir = liveAppDir()): { name: string; text: string; helper: string } {
  return {
    name: AREA_REVIEW_NAME,
    text: `${COMMON_DUTIES_WORDS}\n\n` +
      "Each day the agent reviews its whole area the way the person who owns it would: it opens the dashboards and the live product its brief and memory name, " +
      "finds issues and acts on them (a fix it lands, or a board step with a job), cleans up the product and code it owns, and improves itself: " +
      "it updates its llm-wiki pages, agent files and memory, prunes what is stale, and saves each owner correction and frustration so it never repeats.",
    helper: `node ${join(appDir, "scripts/duties/area-review.ts")} --agent ${agentId}`,
  };
}
