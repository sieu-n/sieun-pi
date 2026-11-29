import { execFile } from "node:child_process";
import { isMain } from "./main-module.ts";
import { readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";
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
 * parity-walk/<date>/. This script never opens a browser. Both walk lights are amber "not measured" while no walk is saved or the saved one
 * is older than WALK_STALE_MS. A `walk_due` item in `flagged` says the walk is older than WALK_DUE_MS or was taken on another pin, so each
 * daily run walks again.
 * With each walk_due item it names whether staging's onboarding changed since the saved walk's staging revision (`stagingOnboarding`), because
 * each fresh staging sign-up screens its first campaign's real creator pool, about 4,800 Jev calls a walk on 11-28 from the prepaid balance prod
 * shares, so the walk makes one only per onboarding change set (rule agreed with Search product, misc. on 11-27).
 * The rest of the output is for the duty's job: `metrics` (the three numbers, commits_behind and walk_age_h), `n` (the screens of the walk
 * each walk number was counted over, 0 while it is stale) and `flagged`.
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
/** The duty runs once a day, so a walk from an earlier day's run is due again; 20 h stays under the 24 h between two daily runs. */
export const WALK_DUE_MS = 20 * 60 * 60_000;
/** A walk older than two daily runs means a run's walk failed or never ran, so its numbers say nothing about 5180 now. */
export const WALK_STALE_MS = 48 * 60 * 60_000;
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
/** One thing the run found, for the duty's job. */
export interface Item { at: number; kind: string; excerpt: string }
export type ParityMetric = "shipped_differences" | "onboarding_problems" | "pin_behind_h";

/**
 * The duty's lights, the headline first. `screens` is the count of screens the walk numbers were counted over, 0 for no walk or a stale
 * one. A number the run did not read is left out of `metrics`, and its light is amber "not measured".
 */
export function parityLights(metrics: Partial<Record<ParityMetric, number>>, screens = 0): Light[] {
  return [
    light("differences between 5180 and staging", metrics.shipped_differences, "<=", 0, "", screens),
    light("broken onboarding steps, 5180 and staging", metrics.onboarding_problems, "<=", 0, "", screens),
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

/** The walk numbers and items for a walk read at `now` against the pin 5180 runs (`livePin`, a full sha); `n` is 0 for no walk or a stale one. */
export function walkReading(walk: ParityWalk | null, livePin: string, now: number): { metrics: Record<string, number>; n: Record<string, number>; flagged: Item[] } {
  if (!walk) {
    return { metrics: {}, n: { onboarding_problems: 0, shipped_differences: 0 }, flagged: [{ at: now, kind: "walk_due",
      excerpt: `no parity walk saved at ${WALK_FILE} yet, so neither walk number is measured; walk and save it there as a ParityWalk (demo-parity.ts)` }] };
  }
  const age = now - Date.parse(walk.at);
  const metrics = { onboarding_problems: walk.onboardingProblems.length, shipped_differences: walk.shippedDifferences.length,
    walk_age_h: Math.round(age / 360_000) / 10 };
  const screens = age > WALK_STALE_MS ? 0 : walk.screens.length;
  const flagged: Item[] = [
    ...walk.onboardingProblems.map(item => ({ at: Date.parse(walk.at), kind: "onboarding_problem", excerpt: `${item.env}, ${item.step}: ${item.what}${item.shot ? ` (${item.shot})` : ""}` })),
    ...walk.shippedDifferences.map(item => ({ at: Date.parse(walk.at), kind: "shipped_difference", excerpt: `${item.screen}: ${item.what}` })),
  ];
  const otherPin = !livePin.startsWith(walk.pin) && !walk.pin.startsWith(livePin.slice(0, walk.pin.length));
  if (age > WALK_DUE_MS || otherPin) {
    const why = [age > WALK_DUE_MS ? `${metrics.walk_age_h} h old` : "", otherPin ? `taken on pin ${walk.pin} while 5180 runs ${livePin.slice(0, 10)}` : ""]
      .filter(Boolean).join(" and ");
    flagged.push({ at: now, kind: "walk_due", excerpt: `the last parity walk is ${why}; walk again and save it to ${WALK_FILE}` });
  }
  return { metrics, n: { onboarding_problems: screens, shipped_differences: screens }, flagged };
}

async function git(...args: string[]): Promise<string> {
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

/** How far the pin trails origin/staging on PIN_PATHS, from the Mac checkout's origin/staging, which its take-in fetches every 5 minutes. */
async function pinLag(pin: string, now: number): Promise<{ metrics: Record<string, number>; flagged: Item[] }> {
  const local = await git("rev-parse", "origin/staging");
  const remote = (await run("git", ["-C", REPO, "ls-remote", "origin", "refs/heads/staging"], { encoding: "utf8" })).stdout.split(/\s/)[0] ?? "";
  const flagged: Item[] = [];
  if (remote && remote !== local) {
    flagged.push({ at: now, kind: "staging_ref_behind", excerpt: `the Mac's origin/staging is ${local.slice(0, 10)} while GitHub's staging is ` +
      `${remote.slice(0, 10)}, so the hours behind staging may read low; the Mac take-in (ai.virev.mac-take-in) fetches it` });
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

/** A fresh_signup_due item with the newest staging land on ONBOARDING_PATHS since the saved walk's staging revision, else onboarding_unchanged. */
async function stagingOnboarding(walk: ParityWalk | null, now: number): Promise<Item> {
  const since = walk ? await git("rev-parse", "--verify", "--quiet", `${walk.staging}^{commit}`).catch(() => "") : "";
  const lands = (await git("rev-list", since ? `${since}..origin/staging` : "-1", ...(since ? [] : ["origin/staging"]), "--", ...ONBOARDING_PATHS))
    .split("\n").filter(Boolean);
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
  const walk = walkReading(saved, live.pin, now);
  const signUp = walk.flagged.some(item => item.kind === "walk_due") ? [await stagingOnboarding(saved, now)] : [];
  const metrics = { ...lag.metrics, ...walk.metrics };
  const json = JSON.stringify({ lights: parityLights(metrics, walk.n.shipped_differences), metrics, n: walk.n,
    flagged: [...live.flagged, ...lag.flagged, ...walk.flagged, ...signUp] });
  if (process.env.OUTPUT_FILE) await writeFile(process.env.OUTPUT_FILE, json);
  else process.stdout.write(`${json}\n`);
}
