import { execFile } from "node:child_process";
import { isMain } from "./main-module.ts";
import { readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { carriedLight, light } from "../../../../../apps/chat/scripts/duties/light.ts";
import type { Light } from "../../../../../apps/chat/web/src/lib/api/shared/duty.ts";

/**
 * The helper of the 5180 parity duty of the agent 5180 designer, run on the owner's Mac (demo-parity-box.ts runs it there over `ssh mac`).
 * The owner asked in #search-design p3 on 11-25: "is 5180 5174 staging prod in parity? 지금 온보딩 등등 개선하고 싶은데 어디서부터 봐야 해?"
 * It prints three lights (`parityLights`), the headline first:
 * - differences between 5180 and staging: what the owner would see differ between 5180's Shipped line and staging.virev.ai on onboarding
 *   and Home in the saved parity walk. Data that differs by world is no difference.
 * - broken onboarding steps, 5180 and staging: steps of onboarding, walked end to end on 5180's Shipped and Staging lines and on
 *   staging.virev.ai in the saved walk, that break, show wrong data or copy, or cannot be reached.
 * - 5180's app code behind staging: hours since the oldest origin/staging commit that touches apps/search or convex/ and that the pin 5180
 *   runs lacks, 0 h when it lacks none. The pin is the one `/__demo/health` names, else the committed apps/virev-demo/PIN when 5180 does not
 *   answer. The target is PIN_BEHIND_MAX_H.
 * The walk is a headful aside-browser walk that the duty's job runs and saves to WALK_FILE as a `ParityWalk`, with its shots beside it under
 * parity-walk/<date>/. This script never opens a browser. A walk is due (`walkDue`) only when 5180 runs another pin than the saved walk's, or
 * origin/staging landed a commit on ONBOARDING_PATHS or HOME_PATHS since the saved walk's staging revision. Otherwise the saved walk still
 * describes 5180 whatever its age, so its numbers stand. While no walk is saved, both walk lights are amber "not measured"; while one is due,
 * they show the saved walk's numbers amber with its day. Either way a `walk_due` item in `flagged` names the reason and its sha. Until 12-01 a walk was due every day, and the designer's 7 days to 12-01 took
 * 7,221 turns and $440, mostly on these walks.
 * With each walk_due item it names whether staging's onboarding changed since the saved walk's staging revision (`signUpItem`), because
 * each fresh staging sign-up screens its first campaign's real creator pool, about 4,800 Jev calls a walk on 11-28 from the prepaid balance prod
 * shares, so the walk makes one only per onboarding change set (rule agreed with Search product, misc. on 11-27).
 * The rest of the output is for the duty's job: `metrics` (the three numbers, commits_behind and walk_age_h), `n` (the screens of the walk
 * each walk number was counted over, 0 while a walk is due) and `flagged`.
 * It measures 5180 against staging only. How far prod (branch main) and 5174 (the Mac's checkout) trail staging is not read here: on 11-30
 * the Mac's origin/main was a commit 31 h older than GitHub's main, so a count from it would be wrong.
 * The duty's definition is demo-parity.duty.json beside this file: its name, text, schedule and helper line. From this folder on
 * us-metal02, this sets the live duty to it:
 *   curl -sS -H 'content-type: application/json' -d "{\"action\":\"set\",\"duty\":$(cat demo-parity.duty.json)}" http://127.0.0.1:5184/api/agents/ag_5180-designer/duties
 */

const run = promisify(execFile);

export const REPO = process.env.LLM_WIKI_REPO || join(homedir(), "Documents/Github/auto-sns-agent");
export const WALK_FILE = process.env.PARITY_WALK_FILE || join(homedir(), ".pi/agent/agents/5180-designer/work/duties/parity-walk.json");
export const DEMO_HEALTH_URL = "http://localhost:5180/__demo/health";
/** The paths whose staging commits 5180 takes through its pin (apps/virev-demo/scripts/materialize.mjs copies apps/search and convex/). */
export const PIN_PATHS = ["apps/search", "convex"];
/** The staging paths of onboarding and the first campaign it files (apps/search/src/lib/onboarding/draft.ts), whose change needs a fresh sign-up. */
export const ONBOARDING_PATHS = ["apps/search/src/routes/app/welcome", "apps/search/src/routes/api/onboarding", "apps/search/src/lib/onboarding", "convex/search/onboarding"];
/**
 * The staging paths of Home, /app/dashboards: the 'analytics-home' entry every default view lands on first (apps/search/src/lib/views/hrefs.ts,
 * convex/search/viewsSeeds.ts), drawn by KeptHome in apps/search/src/lib/dashboards/final, with the Convex reads it calls.
 */
export const HOME_PATHS = ["apps/search/src/routes/app/(analytics)/dashboards", "apps/search/src/lib/dashboards", "convex/search/dashboards.ts",
  "convex/search/dashboardRequests.ts", "convex/search/reportSides.ts"];
/**
 * The most hours 5180's pin may trail staging. The four pin moves of 11-18, 11-20, 11-22 and 11-25 KST came 1.5, 2.4 and 3.4 days apart,
 * and each pinned a staging land under 8 h old, so the oldest missing land was at most about 89 h old before a move. Only 5180 port metal
 * moves the pin.
 */
export const PIN_BEHIND_MAX_H = 96;
/** How long the health read waits: the 30 s every 5180 health check uses (demo-sandbox.ts ANSWER_TIMEOUT_MS). */
const ANSWER_TIMEOUT_MS = 30_000;

export interface WalkProblem { env: string; step: string; what: string; shot?: string }
export interface WalkDifference { screen: string; what: string; shot5180?: string; shotStaging?: string }
/**
 * What the duty job writes to WALK_FILE after each walk: when it walked, the sha `/__demo/health` named, the revision staging.virev.ai/health
 * named, and `screens`, each screen it opened, one entry per env and screen. `env` is 5180-shipped, 5180-staging or staging, and a
 * difference's `screen` is onboarding or home. The file may also name `stagingOrg`, the kept org of the staging sign-in walk.
 */
export interface ParityWalk { at: string; pin: string; staging: string; screens: string[]; onboardingProblems: WalkProblem[]; shippedDifferences: WalkDifference[] }
/**
 * What origin/staging landed since the saved walk's staging revision `since`, newest first: `onboarding` on ONBOARDING_PATHS and `home` on
 * HOME_PATHS. `since` is "" when no walk is saved or its revision is not in the checkout, and `onboarding` then holds only the newest land
 * on ONBOARDING_PATHS, the change set a fresh sign-up names.
 */
export interface StagingLands { since: string; onboarding: string[]; home: string[] }
/** One thing the run found, for the duty's job. */
export interface Item { at: number; kind: string; excerpt: string }
export type ParityMetric = "shipped_differences" | "onboarding_problems" | "pin_behind_h";

/**
 * The duty's lights, the headline first. `screens` is the count of screens the walk numbers were counted over, 0 for no walk or a due
 * one. A number the run did not read is left out of `metrics`, and its light is amber "not measured". `dueWalk` is the saved walk a due
 * walk replaces: its two numbers show amber with the day it was read, because staging lands on Home and onboarding several times a day,
 * and on 12-06 a walk saved minutes earlier with 6 broken steps read "not measured" after one more Home land.
 */
export function parityLights(metrics: Partial<Record<ParityMetric, number>>, screens = 0, dueWalk?: { at: number; screens: number }): Light[] {
  const walkLight = (label: string, value: number | undefined) => dueWalk && value !== undefined
    ? carriedLight(light(label, value, "<=", 0, "", dueWalk.screens), dueWalk.at) : light(label, value, "<=", 0, "", screens);
  return [
    walkLight("differences between 5180 and staging", metrics.shipped_differences),
    walkLight("broken onboarding steps, 5180 and staging", metrics.onboarding_problems),
    light("5180's app code behind staging", metrics.pin_behind_h, "<=", PIN_BEHIND_MAX_H, " h"),
  ];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** The walk file's contents, or an error naming the first field that is wrong. */
export function parseWalk(value: unknown): ParityWalk {
  if (!isRecord(value)) throw new Error("the walk file is not a JSON object");
  const { at, pin, staging, screens, onboardingProblems, shippedDifferences } = value;
  if (!text(at) || Number.isNaN(Date.parse(at))) throw new Error("at: an ISO time");
  if (!text(pin) || !text(staging)) throw new Error("pin and staging: the shas 5180 and staging.virev.ai ran");
  if (!Array.isArray(screens) || !screens.every(text)) throw new Error("screens: a list of the screens the walk opened, such as '5180-shipped onboarding/about-you'");
  if (!Array.isArray(onboardingProblems) || !onboardingProblems.every(item => isRecord(item) && text(item.env) && text(item.step) && text(item.what)))
    throw new Error("onboardingProblems: a list of { env, step, what, shot? }");
  if (!Array.isArray(shippedDifferences) || !shippedDifferences.every(item => isRecord(item) && text(item.screen) && text(item.what)))
    throw new Error("shippedDifferences: a list of { screen, what, shot5180?, shotStaging? }");
  return { at, pin, staging, screens, onboardingProblems: onboardingProblems as WalkProblem[], shippedDifferences: shippedDifferences as WalkDifference[] };
}

/** Why the saved walk no longer describes 5180, in words with the sha that fired, or undefined while it still does. */
export function walkDue(walk: ParityWalk, livePin: string, staging: StagingLands): string | undefined {
  const reasons: string[] = [];
  if (!livePin.startsWith(walk.pin) && !walk.pin.startsWith(livePin.slice(0, walk.pin.length)))
    reasons.push(`5180's pin moved from ${walk.pin.slice(0, 10)} to ${livePin.slice(0, 10)}`);
  if (!staging.since) reasons.push(`the saved walk's staging ${walk.staging.slice(0, 10)} is not in this checkout, so staging changes cannot be read`);
  for (const [area, lands] of [["onboarding", staging.onboarding], ["Home", staging.home]] as const) {
    if (staging.since && lands.length > 0) reasons.push(`staging landed ${lands.length} commit${lands.length === 1 ? "" : "s"} on ${area} since the saved walk's staging ` +
      `${staging.since.slice(0, 10)}, the newest ${lands[0]!.slice(0, 10)}`);
  }
  return reasons.length > 0 ? reasons.join(", and ") : undefined;
}

/**
 * The walk numbers and items for a walk read at `now` against the pin 5180 runs (`livePin`, a full sha) and what staging landed since it;
 * `n` is 0 for no walk or a due one.
 */
export function walkReading(walk: ParityWalk | null, livePin: string, now: number, staging: StagingLands): { metrics: Record<string, number>; n: Record<string, number>; flagged: Item[]; dueWalk?: { at: number; screens: number } } {
  if (!walk) {
    return { metrics: {}, n: { onboarding_problems: 0, shipped_differences: 0 }, flagged: [{ at: now, kind: "walk_due",
      excerpt: `no parity walk saved at ${WALK_FILE} yet, so neither walk number is measured; walk and save it there as a ParityWalk (demo-parity.ts)` }] };
  }
  const metrics = { onboarding_problems: walk.onboardingProblems.length, shipped_differences: walk.shippedDifferences.length,
    walk_age_h: Math.round((now - Date.parse(walk.at)) / 360_000) / 10 };
  const due = walkDue(walk, livePin, staging);
  const screens = due ? 0 : walk.screens.length;
  const flagged: Item[] = [
    ...walk.onboardingProblems.map(item => ({ at: Date.parse(walk.at), kind: "onboarding_problem", excerpt: `${item.env}, ${item.step}: ${item.what}${item.shot ? ` (${item.shot})` : ""}` })),
    ...walk.shippedDifferences.map(item => ({ at: Date.parse(walk.at), kind: "shipped_difference", excerpt: `${item.screen}: ${item.what}` })),
  ];
  if (due) flagged.push({ at: now, kind: "walk_due", excerpt: `${due}; walk again and save it to ${WALK_FILE}` });
  const dueWalk = due ? { at: Date.parse(walk.at), screens: walk.screens.length } : undefined;
  return { metrics, n: { onboarding_problems: screens, shipped_differences: screens }, flagged, ...dueWalk ? { dueWalk } : {} };
}

export async function git(...args: string[]): Promise<string> {
  return (await run("git", ["-C", REPO, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
}

/** The pin 5180 serves by its health answer, or the committed PIN with a `demo_down` item when 5180 does not answer. */
async function livePin(now: number): Promise<{ pin: string; flagged: Item[] }> {
  const committed = await git("show", "HEAD:apps/virev-demo/PIN");
  try {
    const response = await fetch(DEMO_HEALTH_URL, { signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS) });
    const health = await response.json() as { pin?: unknown };
    if (!response.ok || !text(health.pin)) throw new Error(`answered ${response.status} with no pin`);
    const pin = await git("rev-parse", "--verify", `${health.pin}^{commit}`);
    const flagged: Item[] = pin === committed ? [] : [{ at: now, kind: "pin_not_live", excerpt: `5180 serves pin ${pin.slice(0, 10)} while the ` +
      `committed apps/virev-demo/PIN is ${committed.slice(0, 10)}, so 5180 has not restarted onto the last pin move; tell 5180 port metal` }];
    return { pin, flagged };
  } catch (error) {
    return { pin: committed, flagged: [{ at: now, kind: "demo_down", excerpt: `${DEMO_HEALTH_URL} gave no pin (${error instanceof Error ? error.message : String(error)}), ` +
      `so the hours behind staging read the committed PIN ${committed.slice(0, 10)}; frontend bro's d1 owns keeping 5180 up` }] };
  }
}

export type PinLag = { metrics: { pin_behind_h: number; commits_behind: number }; flagged: Item[] };

/**
 * How far the pin trails origin/staging on PIN_PATHS, from REPO's origin/staging. On the Mac its take-in fetches it every 5 minutes, and on
 * us-metal02 (`checkout` "us-metal02's") the box's own fetches do.
 */
export async function pinLag(pin: string, now: number, checkout = "the Mac's"): Promise<PinLag> {
  const local = await git("rev-parse", "origin/staging");
  // On 12-01 from 04:29Z the Mac reached no github.com, ls-remote threw, and the helper printed no lights at all.
  const flagged: Item[] = [];
  const remote = await run("git", ["-C", REPO, "ls-remote", "origin", "refs/heads/staging"], { encoding: "utf8" }).then(({ stdout }) => stdout.split(/\s/)[0] ?? "",
    (error: unknown) => {
      flagged.push({ at: now, kind: "staging_ref_unread", excerpt: `git ls-remote of GitHub's staging failed (${error instanceof Error ? error.message.split("\n").at(-2) ?? error.message : String(error)}), ` +
        `so the hours behind staging read ${checkout} origin/staging ${local.slice(0, 10)}, which may be old` });
      return "";
    });
  if (remote && remote !== local) {
    flagged.push({ at: now, kind: "staging_ref_behind", excerpt: `${checkout} origin/staging is ${local.slice(0, 10)} while GitHub's staging is ` +
      `${remote.slice(0, 10)}, so the hours behind staging may read low` });
  }
  const missing = (await git("rev-list", "--reverse", "--format=%ct", `${pin}..origin/staging`, "--", ...PIN_PATHS))
    .split("\n").filter(line => /^\d+$/.test(line)).map(Number);
  const oldest = missing[0];
  const hours = oldest === undefined ? 0 : Math.round((now / 1000 - oldest) / 360) / 10;
  if (oldest !== undefined) {
    flagged.push({ at: now, kind: "pin_behind", excerpt: `5180's pin ${pin.slice(0, 10)} lacks ${missing.length} apps/search and convex staging ` +
      `commits up to ${local.slice(0, 10)}, the oldest landed ${hours} h ago` });
  }
  return { metrics: { pin_behind_h: hours, commits_behind: missing.length }, flagged };
}

/** What origin/staging landed on onboarding and Home since the saved walk's staging revision (`StagingLands`). */
async function stagingLands(walk: ParityWalk | null): Promise<StagingLands> {
  const since = walk ? await git("rev-parse", "--verify", "--quiet", `${walk.staging}^{commit}`).catch(() => "") : "";
  const lands = async (paths: string[]) => (await git("rev-list", ...(since ? [`${since}..origin/staging`] : ["-1", "origin/staging"]), "--", ...paths))
    .split("\n").filter(Boolean);
  return { since, onboarding: await lands(ONBOARDING_PATHS), home: since ? await lands(HOME_PATHS) : [] };
}

/** A fresh_signup_due item with the newest staging land on ONBOARDING_PATHS since the saved walk's staging revision, else onboarding_unchanged. */
export function signUpItem(walk: ParityWalk | null, staging: StagingLands, now: number): Item {
  const { since, onboarding: lands } = staging;
  if (since && lands.length === 0) {
    return { at: now, kind: "onboarding_unchanged", excerpt: `no staging land since the saved walk's staging ${since.slice(0, 10)} touches onboarding, so ` +
      "reuse its staging onboarding screens and problems and walk staging Home through signIn to the kept walk org" };
  }
  const base = since ? `${lands.length} staging lands since the saved walk's staging ${since.slice(0, 10)} touch onboarding` :
    walk ? `the saved walk's staging ${walk.staging.slice(0, 10)} is not in this checkout` : "no parity walk is saved";
  return { at: now, kind: "fresh_signup_due", excerpt: `${base}; walk staging onboarding as one signUpFresh user with ` +
    `changeSet '${lands[0]?.slice(0, 10) ?? ""}', the newest staging land on onboarding` };
}

async function readWalk(): Promise<ParityWalk | null> {
  const exists = await stat(WALK_FILE).then(() => true, () => false);
  return exists ? parseWalk(JSON.parse(await readFile(WALK_FILE, "utf8"))) : null;
}

if (isMain(import.meta.url)) {
  const now = Date.now();
  const live = await livePin(now);
  const lag = await pinLag(live.pin, now);
  const saved = await readWalk();
  const staging = await stagingLands(saved);
  const walk = walkReading(saved, live.pin, now, staging);
  const signUp = walk.flagged.some(item => item.kind === "walk_due") ? [signUpItem(saved, staging, now)] : [];
  const metrics = { ...lag.metrics, ...walk.metrics };
  const json = JSON.stringify({ lights: parityLights(metrics, walk.n.shipped_differences, walk.dueWalk), metrics, n: walk.n,
    flagged: [...live.flagged, ...lag.flagged, ...walk.flagged, ...signUp] });
  if (process.env.OUTPUT_FILE) await writeFile(process.env.OUTPUT_FILE, json);
  else process.stdout.write(`${json}\n`);
}
