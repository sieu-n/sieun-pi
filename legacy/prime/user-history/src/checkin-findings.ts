import type { Environment, HandoffRule } from "./chat-corrections.ts";
import { type DoneReason, pathLike, type PrState } from "./checkin-done.ts";
import { CHECK_IN_DUTY_ID, type Duty, type DutyRunRecord } from "./shared/chat-duties.ts";
import { areaWords, BOARD_LIMITS, buildGoal, coversStep, goalBelow, isBuildStep, mergedPrs, mergeStep, namesPr, needsGo, openGoals, openTops, planJob, prNumbers,
  releaseStep, requirementGaps, stepGo, targetMet, walkItems } from "./shared/chat-board.ts";
import { C269_AT } from "./shared/release-go.ts";
import type { BoardOp, ChatBoard, OwnerTodo, PlanItem, SessionRow } from "./shared/types.ts";
import { stepIds } from "./shared/step-ids.ts";
import { upkeepWords } from "./shared/upkeep-title.ts";
import { ago, clip, CLOSED, type JobFact, OPEN, ownerLabel, ownerFact, ownerOf, ownerState, parkedBy, plural, quote, type StepMemo, stepOwner, type StepView, waitTarget,
  walk } from "./checkin-steps.ts";
import type { CiRun, Train, TrainRun } from "./checkin-load.ts";
import { type Movers, outsideMover, stepCarrier } from "./checkin-end-state.ts";
import { stepSessions } from "./unmoved-steps.ts";
import { type HoldingTodo, ownerHold, waitRefs } from "./shared/todo-hold.ts";
import { localTime } from "./checkin-settings.ts";
import { GOAL_PUSH_LINK, type GoalPush } from "./checkin-goals.ts";

/** The check-in's board findings: the plan's shape, goals to fold, held and stalled steps, scope misses and owner gates, each with the line the duty job reads (goals: src/checkin-goals.ts). */

/*
 * The plan's shape (c44, reopened 10-12: p253 sat as a top-level item with no steps, status doing, after its work shipped, and the owner had to
 * ask the chat to tidy the plan). The plan is a few area goals with their open steps under them.
 */
/**
 * The open goals with no done line: no `target` and no "Done when" in the note. The owner on 10-18 (c110): a plan "define[s] a clear scope of
 * completion", after ops guy's p45 and p221 sat at 64 of 71 and 60 of 69 steps with no end in sight (board skill, references/plan-and-duties.md).
 * An area that holds goals with targets is no goal (`openGoals`): it is done when they are.
 */
const hasDoneLine = (goal: PlanItem): boolean => !!goal.target || /\bdone when\b/i.test(goal.note ?? "");
export const goalsWithoutDoneLine = (board: ChatBoard | null): PlanItem[] => openGoals(board?.plan ?? []).filter(goal => !hasDoneLine(goal));
/** The check-in's board metrics a readable board reads clean now: no_done_line with no goal missing a done line, plan_risks with no risk step. */
export const boardMetricsClean = (board: ChatBoard | null | undefined): string[] => !board ? [] :
  [...goalsWithoutDoneLine(board).length ? [] : ["no_done_line"], ...planRiskSteps(board).length ? [] : ["plan_risks"]];
/** The goal the alert bridge filed firing alerts under until 10-18; the bridge now starts a triage job per firing rule and files no step. */
export const ALERT_GOAL_TEXT = "Firing prod alerts";
/**
 * The open items that are no task that finishes. A standing risk is one kind. The owner on 10-18 (c110): "stop being paranoid in plan under
 * p45, p221. these should be modeled separately, like in a doc tracking all the known vps infra risks and a duty that checks these." ops guy's
 * p221 held 9 such open steps, like p315 "us-metal01 filesystem fills within 30 days". A firing alert is held by the alert bridge's triage job
 * and counted by the chat's duty, so a risk is an open leaf step under "Firing prod alerts". Upkeep is the other kind: an open goal or step whose
 * title reads like upkeep (`upkeepWords`), such as the AI harness chat's "Every duty in every chat is green", open at 102 of 109 on 10-19.
 */
export function planRiskSteps(board: ChatBoard | null): PlanItem[] {
  const found: PlanItem[] = [];
  for (const goal of openTops(board?.plan ?? [])) {
    if (goal.text.trim() === ALERT_GOAL_TEXT) walkItems(goal.children, item => { if (OPEN.has(item.status) && !item.children.length) found.push(item); });
    else walkItems([goal], item => { if (OPEN.has(item.status) && upkeepWords(item.text)) found.push(item); });
  }
  return found;
}
export const noDoneLineLine = (goals: readonly PlanItem[]): string =>
  `${goals.map(goal => `${goal.id} ${quote(goal.text)}`).join(", ")} ${goals.length === 1 ? "has" : "have"} no done line: give each a note that starts with "Done when" ` +
  "and the check the owner would make by hand, or a target (board skill, references/plan-and-duties.md)";
/** The plan-and-duties line for `planRiskSteps` items: one sentence for the standing risks and one for the upkeep titles. */
export function riskStepsLine(items: readonly PlanItem[]): string {
  const upkeep = items.filter(item => upkeepWords(item.text));
  const risks = items.filter(item => !upkeepWords(item.text));
  const ids = (list: readonly PlanItem[]) => `${list.slice(0, 5).map(item => item.id).join(", ")}${list.length > 5 ? " and more" : ""}`;
  return [
    ...risks.length ? [`${plural(risks.length, "open step")} ${risks.length === 1 ? "holds a standing risk or a resolved alert" : "hold standing risks or resolved alerts"} ` +
      `(${ids(risks)}): close each whose alert resolved, and move each standing risk to the chat's wiki risk page with a duty metric that checks it`] : [],
    ...upkeep.length ? [`${upkeep.map(item => `${item.id} ${quote(item.text)}`).slice(0, 3).join(", ")}${upkeep.length > 3 ? ` and ${upkeep.length - 3} more` : ""} ` +
      `${upkeep.length === 1 ? "reads" : "read"} like upkeep, and the plan holds only tasks that finish: make the keeping a duty metric that checks it the way the ` +
      "owner would, close the item with a note naming the duty, and keep only a fix that is still open as a step with a \"Done when\" line"] : [],
  ].join(". ") + " (board skill, references/plan-and-duties.md)";
}

/**
 * The open top-level items with no step under them: a step filed as a goal. An item below the top level with a target and no steps is a step
 * whose done line is measured, and goal_gaps reads its number: Crawler VP's p683 "Refresh every read Instagram account at least weekly" under
 * goal p829 has a target, a live job and a dated wait, and loose_goals told the chat to give it a step in 9 check-ins in a row on 10-21.
 * A top-level goal with a done line and a live owner (a working job or a waitFor) is one finishable task, and a step under it would only copy
 * it: Crawler VP's p1076 "Let onboarding render several shop pages at once" had a target, a "Done when" note, crawler ops train working on it
 * and a waitFor, and on 10-28 loose_goals told the chat to add a step under it in two check-ins in a row while its due list said to add none.
 */
export const looseGoals = (board: ChatBoard | null, facts: readonly JobFact[] = []): PlanItem[] =>
  openTops(board?.plan ?? []).filter(goal => !goal.children.length &&
    !(hasDoneLine(goal) && (!!goal.waitFor?.trim() || ownerOf(goal, facts)?.state === "working")));
/** An open goal past BOARD_LIMITS.openGoals that has no number, or no live job to push it: `open` is how many open goals the board holds. */
export interface ExtraGoal { goal: PlanItem; lacks: "number" | "owner"; open: number }
/**
 * When the board holds more than BOARD_LIMITS.openGoals open goals, the ones with no number (`no_number`) or no live owner job where one is
 * needed (`start`). A goal at target, waiting on the owner's answer or on a time has nothing to add. Goals that all carry a live number and a
 * live owner raise nothing, whatever their count: Crawler VP was flagged for 13 such goals in 13 check-ins in a row on 10-19.
 */
export function extraGoals(pushes: readonly GoalPush[]): ExtraGoal[] {
  if (pushes.length <= BOARD_LIMITS.openGoals) return [];
  return pushes.flatMap((push): ExtraGoal[] => push.act === "no_number" ? [{ goal: push.goal, lacks: "number", open: pushes.length }]
    : push.act === "start" ? [{ goal: push.goal, lacks: "owner", open: pushes.length }] : []);
}
/** The open items right under a closed (done or dropped) item, board order: a closed goal with open work is a lie. */
export function openUnderClosed(board: ChatBoard | null): { item: PlanItem; parent: PlanItem }[] {
  const found: { item: PlanItem; parent: PlanItem }[] = [];
  walkItems(board?.plan ?? [], item => { if (CLOSED.has(item.status)) for (const child of item.children) if (OPEN.has(child.status)) found.push({ item: child, parent: item }); });
  return found;
}
export const underClosedLine = ({ item, parent }: { item: PlanItem; parent: PlanItem }): string =>
  `${item.id} ${quote(item.text)} is open under closed ${parent.id}: close it, or reopen ${parent.id} if the work is real`;
export const lookDoneLine = ({ item, reason }: { item: PlanItem; reason: string }): string => `${item.id} ${quote(item.text)} ${item.status}, looks done: ${reason}; close it with a note that names this`;
/**
 * A top-level goal with a target gets a step under it rather than a move: launch main bro 10-15 14:08Z was told to move p125 and p126, its
 * top-level d1 and d2 duty metric items, "with plan_update parent", and p126 carries d2's target.
 */
export const looseGoalLine = (goal: PlanItem): string => goal.target
  ? `${goal.id} ${quote(goal.text)} is a goal with a target and no steps: add a step under it (plan_add with parent ${goal.id}) whose job moves ` +
    "its number, or close it if its work shipped"
  : `${goal.id} ${quote(goal.text)} is a top-level item with no steps: move it under the goal it belongs to with plan_update parent, give it ` +
    "steps, or close it if its work shipped";
export const extraGoalsLine = ({ goal, lacks, open }: ExtraGoal): string => `${goal.id} ${quote(goal.text)} is one of ${open} open goals, over the target of ` +
  `${BOARD_LIMITS.openGoals}, and ${lacks === "number"
    ? "has no number: give it a target from the owner's words with plan_update target, or close it if it is no goal of its own"
    : `no live job owns its number: set one live job on its push step (duty "${GOAL_PUSH_LINK}"), or close it if its work shipped`}. ` +
  "A goal with a live number and owner needs nothing here, under an area goal or at the top level";

/**
 * A goal held only by other threads (c45, owner 10-12 on chat bugfix temp: p1 "Old chats show in the sidebar again" stayed open after its fix
 * shipped, because its last step p3 waited for "next chat release with the fix", owned by the AI harness VP thread; that thread was busy with
 * other work, so p3 counted as live and no line named it). The goal has a closed step (its own work happened), no target it is short of, and
 * every open leaf step under it is held by another thread: its owner is a thread, or it has no owner of this chat and its waitFor names a
 * thread (`waitTarget`). A step of the chat, a subagent's step and a step with a For you todo keep the goal here, and so does a target gap: a
 * goal short of its number is still this chat's to push (Crawler VP 10-12: p19, 32 of 180 Mbps, waited on the release owner's ramp). The
 * check-in checks the wait against the real state and closes the goal on that evidence, or hands the leftover to the holding thread and
 * closes it here, or adds the step of its own that comes after the wait. A step whose own run, probe, land or push has not landed is never
 * closed for a hand-off (`unlandedClose`, AI harness 10-14 17:01 KST).
 *
 * A root the chat started with rlm.create_session is the chat's own job, never another thread (launch main bro 10-14 04:1xZ to 04:2xZ: a
 * check-in started "release driver", session 01a1389b, and moved p75 and p77 of p81 and p56, p57, p87 and p97 of p82 onto it; it is a
 * top-level row, so its steps read as a `thread:` owner and both goals were flagged). `jobs` holds the chat's roots from the job registry
 * (`rootsOf`, names or ids); a row whose name is one of them adds its session id. A step whose owner, or whose waitFor's thread
 * (`waitTarget`), is one of these keeps the goal here.
 */
export interface HeldGoal { goal: { id: string; text: string }; steps: { item: PlanItem; thread: { id: string; name: string } }[] }
export function heldElsewhere(views: readonly StepView[], board: ChatBoard | null, rows: readonly Pick<SessionRow, "id" | "name" | "archived">[], self: ReadonlySet<string>,
  jobs: readonly string[] = [], paused: ReadonlySet<string> = new Set()): HeldGoal[] {
  // A goal with a goal of its own open under it still has that goal's work (`withGoals` gives those steps to the goal below).
  const settled = (goal: PlanItem): boolean => goal.children.some(child => CLOSED.has(child.status)) &&
    (!goal.target || targetMet(goal.target)) && !goalBelow(goal);
  const tops = new Map<string, PlanItem>();
  walkItems(board?.plan ?? [], item => { tops.set(item.id, item); });
  const own = new Set([...jobs, ...rows.filter(row => jobs.includes(row.name)).map(row => row.id)]);
  const other = (thread: { id: string; name: string } | undefined) => thread && !own.has(thread.id) && !own.has(thread.name) ? thread : undefined;
  // A step the owner holds is no other thread's to move, so the goal is never handed to that thread: an open For you todo links it, or the
  // thread's chat is paused by him (`paused`). At 00:00Z on 10-18 the AI harness check-in told p200's two wiki threads to finish p534 and p535,
  // which both waited on t51 for his focus pause. A thread asleep on a board.wake moves its step by itself: from 00:30Z p534 and p535 sat with
  // threads asleep on their own CI runs 39081582639 and 39072950667, and p200 was flagged 13 more times.
  const todos = board?.todos ?? [];
  const holder = (view: StepView): { id: string; name: string } | undefined => {
    if (view.mine || view.cls === "foryou" || view.owner?.wake !== undefined || ownerHold(view.item, todos) !== undefined) return undefined;
    const thread = view.owner ? view.owner.key.startsWith("thread:") ? { id: view.owner.key.slice("thread:".length), name: view.owner.name } : undefined
      : waitTarget(view.item.waitFor, rows, self);
    return thread && !paused.has(thread.id) ? other(thread) : undefined;
  };
  const goals = new Map<string, HeldGoal | null>();
  for (const view of views) {
    const goal = view.goal ?? { id: view.item.id, text: view.item.text };
    const thread = holder(view);
    const held = goals.get(goal.id);
    if (held === null) continue;
    goals.set(goal.id, thread ? { goal, steps: [...held?.steps ?? [], { item: view.item, thread }] } : null);
  }
  return [...goals.values()].filter((held): held is HeldGoal => held !== null && tops.get(held.goal.id) !== undefined && settled(tops.get(held.goal.id)!));
}
export const heldLine = ({ goal, steps }: HeldGoal): string => `${goal.id} ${quote(goal.text)} has no open work of its own: ` +
  steps.map(({ item, thread }) => `${item.id} ${quote(item.text)} is held by the ${clip(thread.name, 40)} thread (thread:${thread.id})` +
    (item.waitFor ? ` and waits for ${quote(item.waitFor)}` : "")).join("; ") +
  ". Check the wait against the real state now: if it is met, close the step and the goal on that evidence. If not, send that thread the " +
  "leftover in one message with what it must check. A step whose run, probe, land or push has not finished green and landed stays open with " +
  "its job; close a step here with a note naming the thread only when what is left is that thread's own " +
  "work. Keep the goal while a step under it is open, or when more work of this chat comes after the wait, and add that step now";

/**
 * An open step whose wait is over (c45): its waitFor names plan steps or For you todos of this board (`p67`, `t8`), and everything it names is
 * met. A named step is closed, a named todo answered, and a named PR (`prNumbers`) merged by a done merge step whose text names it. A step id in
 * a "see" reference is a pointer, not the wait (slack green guy 10-13: "#226 and #234 merged (see p74)" read as met when p74 merged only #226
 * and #234's merge, p124, was open). A PR the waiting step's own text names is its own merge, not its wait. The board cannot show a run or a
 * check ("then a green re-run of #229 on the Air"), so the step ids, todos and PRs are what is checked. A clause that names a hold or a land
 * ("hold11", "land 34"), or a lift, green run, land or deploy with no step id or PR of its own, is a wait the board cannot check, so the wait is
 * not over (Crawler VP 10-13: p144 waited for "hold11 lifts, then the ... runs rerun green for land 34"). A step id after another board's
 * possessive ("the API portal's own p8", "VP of CI's p134", "its p128") is that board's step: p144's "the API portal's own p8" read as this
 * board's done p8. Such an id, and one tied to a chat's session id ("t17 in chat <id>", `waitRefs`), is read on that chat's board (`others`),
 * and the wait is not over while one cannot be read: CI and RepoOps p420's "t17 in chat 01a16213-..." read the chat's own done t17. The ids
 * are `stepIds` with `dropAfterName`, so a percentile word ("drain search_ms p50 is back"), an id in a ref or one after a name word ("queue
 * cuts t9") is no board id. A bare todo id answered before the waitFor got its text (`answeredAt` before `waitForAt`) is unresolved, since the
 * wait cannot be on that answer: sep launch!! p144 waited for "walk 28; t52 Jev credits", meant the credits todo on another chat, and three
 * check-ins on 11-02 read this board's t52, answered 10-28, as the wait over. A clause that names a CI run id and an awaited "green" stays open whatever ids it also names ("is green (run
 * 38289995168)" is a run already seen). A waitFor that names another thread is left out, since its ids may be that thread's. The step is due
 * now, whatever its waitUntil.
 */
export interface WaitMet { view: StepView; over: string[]; run?: CiRun }
const SEE_IDS = /\bsee\s+(?:also\s+)?[pt]\d+(?:\s*(?:,|and)\s*[pt]\d+)*\b/gi;
const UNCHECKED_NAME = /\b(?:hold|land)[\s-]*\d+\b/i;
const UNCHECKED_EVENT = /\b(?:lifts?|lifted|green|re-?runs?|lands?|landed|deploy(?:s|ed)?|promote[sd]?)\b/i;
const CI_RUN_ID = /\b\d{9,}\b/;
const AWAITED_GREEN = /(?<!\b(?:is|was|are|were|went|turned|stayed)\s+)\bgreen\b/i;
const boardIds = (text: string): string[] => stepIds(text, { dropAfterName: true });
export function waitsMet(views: readonly StepView[], board: ChatBoard | null, rows: readonly Pick<SessionRow, "id" | "name" | "archived">[], self: ReadonlySet<string>,
  others: ReadonlyMap<string, ChatBoard | null | undefined> = new Map()): WaitMet[] {
  const index = (of: ChatBoard | null | undefined) => {
    const items = new Map<string, PlanItem>();
    walkItems(of?.plan ?? [], item => { items.set(item.id, item); });
    return { items, todos: new Map((of?.todos ?? []).filter(todo => !(todo as HoldingTodo).chat).map(todo => [todo.id, todo])) };
  };
  const own = index(board);
  const { items } = own;
  const merges = [...items.values()].filter(item => item.status === "done" && mergeStep(item.text));
  const met = (id: string, { items, todos }: ReturnType<typeof index>, on = "", setAt?: string): string[] => {
    const item = items.get(id);
    if (item) return CLOSED.has(item.status) ? [`${id}${on} is ${item.status}`] : [];
    const todo = todos.get(id);
    if (!todo || !(todo.done || (todo.reply ?? "").trim() !== "")) return [];
    // A wait set after this todo's answer waits on something else, so the id stays unresolved; a todo with no stamp was answered before any.
    return setAt && (todo.answeredAt ?? "") < setAt ? [] : [`${id}${on} is answered (read the answer: a hold is not a go)`];
  };
  return views.flatMap(view => {
    const { waitFor } = view.item;
    if (!boardIds(waitFor ?? "").some(id => id !== view.item.id) || /\bthreads?\b/i.test(waitFor!) || waitTarget(waitFor, rows, self)) return [];
    // An id the wait ties to another chat is read on that chat's board, and one it cannot tie to a readable board is never over (`waitRefs`).
    const { refs, rest: scoped } = waitRefs(waitFor!.replace(SEE_IDS, ""), rows);
    const named = boardIds(scoped).filter(id => id !== view.item.id);
    const linked = refs.flatMap(ref => {
      if (ref.chat === null) return [[]];
      if (self.has(ref.chat)) return [met(ref.id, own)];
      const other = others.get(ref.chat);
      return [other ? met(ref.id, index(other), ` in chat ${ref.chat}`) : []];
    });
    const prs = prNumbers(scoped).filter(pr => !namesPr(view.item.text, pr));
    const unchecked = scoped.split(/[,;]|\bthen\b/).some(clause => UNCHECKED_NAME.test(clause) || CI_RUN_ID.test(clause) && AWAITED_GREEN.test(clause) ||
      UNCHECKED_EVENT.test(clause) && !boardIds(clause).some(id => id !== view.item.id) && !prNumbers(clause).length);
    if (unchecked) return [];
    const over = named.flatMap(id => met(id, own, "", view.item.waitForAt));
    const merged = prs.flatMap(pr => { const by = merges.find(item => namesPr(item.text, pr)); return by ? [`#${pr} is merged (${by.id} is done)`] : []; });
    return over.length + merged.length + linked.length > 0 && over.length === named.length && merged.length === prs.length && linked.every(found => found.length)
      ? [{ view, over: [...over, ...linked.flat(), ...merged] }] : [];
  });
}
export const waitMetLine = ({ view, over, run }: WaitMet): string =>
  `${view.item.id} ${quote(view.item.text)} waits for ${quote(view.item.waitFor ?? "")}, and ${over.join(" and ")}: the wait is over, act on it now ` +
  (run ? "(a cancelled run never turns green: rerun it, or push fresh and put the new run in waitFor, or wait on the hold that cancelled it)"
    : "(start it, or close it if the wait made it moot)");
/**
 * How long a step may still name a cancelled run before the check-in flags it: the chat repoints the wait when the job reports the cancel (api
 * portal vp 10-13: Fable's land-34 loop cancelled p9's run 38408618643 at 13:55:56Z, the job reported it at 13:57Z, and the chat set p9 to wait
 * on the release at 14:10Z).
 */
export const DEAD_RUN_MS = 30 * 60_000;
/**
 * The steps whose wait ended with no green, as `wait_met`: the waitFor names a run the CI cache (`train`) shows cancelled over DEAD_RUN_MS ago
 * and no run it names is queued or running (`deadRun`). 10-13 23:07 KST counted five such steps as blocked_on_others: api portal vp p9, p12 and
 * p14 and launch main bro p75 and p84, whose runs Fable's land-34 loop and 14:05Z stop had cancelled.
 *
 * A step whose owner works on it, or sleeps on a board.wake the service still owes (`withWakes` makes that owner working), is the owner's to
 * rerun, as `endState` reads it moving. Ops guy 10-15: Fable's holds U to AA cancelled the ops train's runs, the job slept on a wake at each
 * hold's cap (05:02Z, 06:45Z, 08:40Z), and the 04:36Z, 06:36Z and 08:36Z check-ins still counted 22, 28 and 1 of its steps as wait_met.
 */
export function deadRunWaits(views: readonly StepView[], train: Train | undefined, now: number): WaitMet[] {
  return views.flatMap(view => {
    if (view.owner?.state === "working") return [];
    const green = greenLater(view.item, train);
    if (green) return [{ view, over: [green] }];
    const run = deadRun(view.item, train);
    return run && now - run.updatedAt > DEAD_RUN_MS ? [{ view, run, over: [`run ${run.id} was cancelled ${ago(now - run.updatedAt)} ago and nothing reruns it`] }] : [];
  });
}

const COMMIT = /\b[0-9a-f]{7,40}\b/g;
/**
 * Why a step that waits for a commit's run to go green is over, from the CI cache: each commit its waitFor names has a green run of the workflow
 * the waitFor names (every run of the commit when it names none) is green, or was cancelled while a later push run of the same workflow on the
 * same branch went green, which holds the commit since nobody force-pushes. Undefined while a run is going, a run failed, or a clause names something else.
 * VP of CI 10-15: p192 and p194 waited from 11:07Z for "origin 2d6cdcaec0's push verify-dev run green"; a newer push cancelled run 38725138542
 * at 13:35Z, run 38743107248 on a43b35a24b went green at 15:09Z, and the 15:00Z check-in still read p192 as stalled for 11 h.
 */
export function greenLater(item: Pick<PlanItem, "waitFor">, train: Train | undefined): string | undefined {
  const clauses = (item.waitFor ?? "").split(/[,;]|\bthen\b/).map(clause => clause.trim()).filter(Boolean);
  const runs = [...train?.all?.values() ?? []];
  if (!clauses.length || !runs.length) return undefined;
  const found: string[] = [];
  for (const clause of clauses) {
    const shas = clause.match(COMMIT) ?? [];
    if (!shas.length || !AWAITED_GREEN.test(clause)) return undefined;
    for (const sha of shas) {
      const own = runs.filter(run => run.sha?.startsWith(sha));
      const named = own.filter(run => run.workflow && new RegExp(`\\b${run.workflow.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(clause));
      const watched = named.length ? named : own;
      if (!watched.length) return undefined;
      for (const run of watched) {
        if (run.conclusion === "success") { found.push(`run ${run.id} on ${sha} is green`); continue; }
        const later = run.conclusion === "cancelled" && run.event === "push" ? runs.filter(other => other.workflow === run.workflow && other.ref === run.ref &&
          other.event === "push" && (other.createdAt ?? 0) > (run.createdAt ?? Infinity) && other.conclusion === "success").sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))[0] : undefined;
        if (!later) return undefined;
        found.push(`run ${run.id} on ${sha} was cancelled, and the later push run ${later.id} on ${later.ref} at ${later.sha?.slice(0, 10)}, which holds it, is green`);
      }
    }
  }
  return found.join(" and ");
}

/**
 * The fields of a chat duty (`<data dir>/duties/<chat>.json`) the fold reads. `unmeasured` marks a duty with no met or missed run on record
 * (`markUnmeasured`), which no goal folds into. `chat` marks an active duty of another live chat (`checkInDuties`), which only a goal's note can
 * name as its cover (`goalsWithoutDuty`); nothing folds into it and it runs no heartbeat of this chat.
 */
export type DutyRef = Pick<Duty, "id" | "name" | "goal" | "status" | "boardGoal"> & { unmeasured?: true; chat?: string };
/**
 * Marks each duty with no met or missed run in `runs` as unmeasured. On 10-17 the check-in of "TikTok listing drops" (01a143d5) said to fold
 * p1 into d1, whose only run was an error and whose d1.last-runs.json was empty, while a live job still built d1's precheck.
 */
export function markUnmeasured<T extends DutyRef>(duties: readonly T[], runs: readonly Pick<DutyRunRecord, "duty" | "verdict">[]): T[] {
  const measured = new Set(runs.filter(run => run.verdict === "met" || run.verdict === "missed").map(run => run.duty));
  return duties.map(duty => measured.has(duty.id) ? duty : { ...duty, unmeasured: true as const });
}
/** Where `checkInDuties` reads duties: the DutyStore. */
export interface DutySource {
  chats(): Promise<string[]>;
  list(chatId: string): Promise<Duty[]>;
  runs(chatId: string): Promise<Pick<DutyRunRecord, "duty" | "verdict">[]>;
}
/**
 * The duties a chat's check-in reads: its own, marked by `markUnmeasured`, then the active duties of every other chat that `live` takes, marked
 * with their `chat`. A goal's note may name one of those as its cover: chat-057a's p1 says the AI harness chat's Whole system duty watches it.
 */
export async function checkInDuties<T extends Duty>(store: { chats(): Promise<string[]>; list(chatId: string): Promise<T[]>; runs: DutySource["runs"] },
  chatId: string, live: (chatId: string) => Promise<boolean> = async () => true): Promise<(T | DutyRef)[]> {
  const own: (T | DutyRef)[] = markUnmeasured(await store.list(chatId), await store.runs(chatId));
  for (const other of await store.chats()) {
    if (other === chatId || !(await live(other))) continue;
    for (const duty of await store.list(other).catch(() => [] as T[])) {
      if (duty.status === "active" && duty.id !== CHECK_IN_DUTY_ID) own.push({ id: duty.id, name: duty.name, goal: duty.goal, status: duty.status, chat: other });
    }
  }
  return own;
}
/**
 * The active duty that runs a goal's work: the duty whose `boardGoal` is the goal, else the first whose name and goal share at least
 * FOLD_AREA_WORDS area words (`areaWords`) with the goal's text, and at least half of the goal's. On VP of CI's board p72 shares 6 of 11 with the
 * duty "Git rules" and p75 7 of 9 with "Repo design"; p10 "Staging promotes to prod on its own" shares 2 with "Git rules" and p60 4 of 9 with
 * "Repo design", and neither is that duty's work. The word match is only for a duty with no `boardGoal`: on frontend bro p102 took the open
 * steps of d2's goal p14 after p14 folded, and folding p102 into d2 by its words would fold each new holder again.
 */
export const FOLD_AREA_WORDS = 3;
export function dutyFor(goal: Pick<PlanItem, "id" | "text">, duties: readonly DutyRef[]): DutyRef | undefined {
  const active = duties.filter(duty => duty.status === "active");
  const words = areaWords(goal.text);
  const shared = (duty: DutyRef) => { const other = areaWords(`${duty.name} ${duty.goal}`); return [...words].filter(word => other.has(word)).length; };
  return active.find(duty => duty.boardGoal === goal.id) ??
    active.find(duty => duty.boardGoal === undefined && shared(duty) >= FOLD_AREA_WORDS && shared(duty) * 2 >= words.size);
}

/**
 * A goal to fold (c46, owner 10-12 via VP of CI: he asked whether p15 was done and whether every item was pushed through). p15, p72 and p75 stayed
 * open at the 14:07 check-in: their own work ran as the chat's duties and their open steps rode other goals' jobs. An open goal folds when an
 * active duty of the chat runs its work (`dutyFor`), or when every open step right under it has a home in another goal: an open item there with
 * the same job (not the chat itself, not a thread); for a step with no job of its own, the item its waitFor names by id or whose job its waitFor
 * names. A step with its own job that no other goal shares stays, whatever it waits for, and so does a step on its own goal's job. `moves` puts
 * each step with a home under the goal that holds that item, never under a step; `left` are a duty goal's open steps with no home, which the check-in places itself. A goal another fold
 * moves steps into does not fold, and a duty's goal is never a home. Board order.
 */
export interface FoldMove { item: PlanItem; home: PlanItem; why: string }
/**
 * A goal that carries the owner's number or words, a `target` or requirement lines, is his to close, never a fold: on 10-18 the AI harness
 * check-in folded p524 "Your Prime chat runs on the new iWebFusion server" at 12:57 KST, and Crawler VP's flagged p680 (Meta Ads, 161,000 of
 * 3,000,000 advertisers) and p681 (TikTok Shop, 1,118 of 2,000 products a minute) only because their steps rode crawler ops train.
 */
export const ownersGoal = (goal: Pick<PlanItem, "target" | "requirements">): boolean => goal.target !== undefined || (goal.requirements?.length ?? 0) > 0;
/**
 * A duty's board goal, or a goal with an open fix step of a duty metric (`duty`), holds that duty's work and stays open: on 10-18 the VP of CI
 * check-in folded p75 "Monorepo and GitHub Actions are designed right", d3's boardGoal, with p239 to p242 open on d3's metrics, and d3's headline
 * read 0 review problems with 7 open.
 */
export const dutysGoal = (goal: PlanItem, duties: readonly Pick<DutyRef, "boardGoal">[]): boolean => {
  if (duties.some(duty => duty.boardGoal === goal.id)) return true;
  let fix = false;
  walkItems(goal.children, item => { if (item.duty !== undefined && OPEN.has(item.status)) fix = true; });
  return fix;
};
export interface FoldGoal { goal: PlanItem; duty?: DutyRef; moves: FoldMove[]; left: PlanItem[] }
export function goalsToFold(board: ChatBoard | null, facts: readonly JobFact[], self: ReadonlySet<string>, duties: readonly DutyRef[]): FoldGoal[] {
  const goals = (board?.plan ?? []).filter(goal => OPEN.has(goal.status));
  const measured = duties.filter(duty => !duty.unmeasured && duty.chat === undefined);
  const byDuty = new Map(goals.flatMap(goal => { const duty = dutyFor(goal, measured); return duty ? [[goal.id, duty] as const] : []; }));
  /** A job that names work of this chat: not the chat itself and not another thread. */
  const workJob = (item: PlanItem): string | undefined => {
    const job = planJob(item.job);
    return job === undefined || self.has(job) || ownerFact(facts.filter(fact => fact.key.startsWith("thread:")), job) ? undefined : job;
  };
  const folds: FoldGoal[] = [];
  const homeGoals = new Set<string>();
  // A duty metric's fix step filed at the top level with its job at work is that job's work, not a goal the duty runs: the AI harness chat's
  // 10-15 14:02Z, 16:02Z and 16:45Z check-ins said to close p478 and p479 (d6 metrics) while their jobs (mac usable resident workers, then fix
  // mac stays usable 23:35) worked on them.
  const fixing = (goal: PlanItem): boolean => goal.duty !== undefined && ownerOf(goal, facts)?.state === "working";
  for (const goal of goals) {
    if (fixing(goal) || ownersGoal(goal) || dutysGoal(goal, duties)) continue;
    const duty = byDuty.get(goal.id);
    if (!duty && homeGoals.has(goal.id)) continue;
    // A home is an open goal, never a step: on ops guy's board (10-16 01:08) p259 and p260 were to fold under p138 "Fix: the M1 Air's Docker
    // memory chart has gaps", a step of p45, because p138 had the job ops train. A goal that has the job itself comes first.
    const homes: { item: PlanItem; goal: PlanItem }[] = [];
    for (const other of goals) {
      if (other === goal || byDuty.has(other.id) || folds.some(fold => fold.goal === other)) continue;
      walkItems([other], item => { if (OPEN.has(item.status)) homes.push({ item, goal: other }); });
    }
    const first = (match: (item: PlanItem) => boolean) => homes.find(entry => entry.item === entry.goal && match(entry.item)) ?? homes.find(entry => match(entry.item));
    const where = (entry: { item: PlanItem; goal: PlanItem }) => entry.item === entry.goal ? entry.goal.id : `${entry.item.id} of ${entry.goal.id}`;
    const homeOf = (step: PlanItem): { home: PlanItem; why: string } | undefined => {
      const job = workJob(step);
      // A step with a job of its own rides another goal only on that job: p96 has its own job and waits for p97 of another goal, and stays.
      // A step on its own goal's job is home already: p192, the goal ops train lands, holds ops train's steps (ops guy 10-16).
      if (job !== undefined) {
        const same = job === workJob(goal) ? undefined : first(item => workJob(item) === job);
        return same ? { home: same.goal, why: `${where(same)} has its job ${job}` } : undefined;
      }
      for (const id of stepIds(step.waitFor ?? "")) {
        const home = homes.find(entry => entry.item.id === id);
        if (home) return { home: home.goal, why: `it waits for ${where(home)}` };
      }
      const named = step.waitFor ? first(item => { const other = workJob(item); return other !== undefined && phrasePattern(other)?.test(step.waitFor!) === true; }) : undefined;
      return named ? { home: named.goal, why: `it waits for the job ${workJob(named.item)} of ${where(named)}` } : undefined;
    };
    const moves: FoldMove[] = [];
    const left: PlanItem[] = [];
    const found = new Set<string>();
    for (const step of goal.children.filter(child => OPEN.has(child.status))) {
      const home = homeOf(step);
      if (home) { moves.push({ item: step, home: home.home, why: home.why }); found.add(home.home.id); }
      else left.push(step);
    }
    if (!duty && (!moves.length || left.length)) continue;
    folds.push({ goal, ...(duty ? { duty } : {}), moves, left });
    for (const id of found) homeGoals.add(id);
  }
  return folds;
}
/**
 * The open top-level goals of a chat that has no active duty, in board order; none when the chat has one (duty proposals 10-12: five chats
 * held open goals with no duty and no metric flagged them). The built-in check-in is no duty here. A goal with an open todo linked to it or to
 * one of its steps is left out, because For you already asks: 'spec and monitoring system' (01a140fb) got this finding on p5 in 14 check-ins
 * in a row while t1, linked to p5, asked the owner from 10-16 04:54Z on whether to read the daily report every morning. Only a goal whose
 * owner words ask for standing or repeated work counts (`asksStanding`), and never one whose own waitUntil ends it within a day: 'disk space
 * change' (01a14cac) p1 "Measure how free disk space changes over 25 minutes", two readings and a wake, was flagged two runs in a row on 10-18.
 */
export function goalsWithoutDuty(board: ChatBoard | null, duties: readonly DutyRef[], now = Date.now()): PlanItem[] {
  const active = duties.filter(duty => duty.status === "active" && duty.id !== CHECK_IN_DUTY_ID);
  if (active.some(duty => duty.chat === undefined)) return [];
  const asked = new Set((board?.todos ?? []).flatMap(todo => !todo.done && todo.step ? [todo.step] : []));
  const asks = (goal: PlanItem): boolean => { let found = false; walkItems([goal], item => { if (asked.has(item.id)) found = true; }); return found; };
  const endsSoon = (goal: PlanItem): boolean => { const until = Date.parse(goal.waitUntil ?? ""); return Number.isFinite(until) && until - now <= DAY_MS; };
  return (board?.plan ?? []).filter(goal => OPEN.has(goal.status) && !asks(goal) && !namesDuty(goal.note ?? "", active) && asksStanding(goal) && !endsSoon(goal));
}
const DAY_MS = 24 * 60 * 60_000;
/**
 * Words in the owner's words for a goal that ask for standing or repeated work: "keep a page updated", "every morning", "daily", "never one
 * slow queue", "on its own". "every" and "each" count only before a time ("every day", "each week", "every 30 min"), never "for every source".
 * "monitoring" counts at the end of a clause or before an object or "of" ("keep monitoring", "monitoring the queue", "monitoring of X"), never
 * before a noun it names a kind of: sep launch!!'s p2 "for a list of thousands of monitoring brands" read as standing work 10 check-ins in a
 * row on 10-27.
 */
const MONITORING_OBJECT = "of|for|the|a|an|it|its|them|that|this|these|those|every|each|all|any|our|their|my|his|her|and|or|to|on|in|at|with|until|so|how|whether";
const STANDING = new RegExp("\\b(?:daily|weekly|hourly|nightly|standing|never|whenever|(?:every|each)\\s+(?:day|morning|evening|night|week|month|hour|run|time|" +
  "\\d+\\s*(?:min(?:ute)?s?|h|hours?|days?))|always|on its own|by itself|any ?more|keeps?|kept|stays?|ongoing|continuous(?:ly)?|monitors?|" +
  `monitoring(?!\\s+(?!(?:${MONITORING_OBJECT})\\b)\\w)|recurring|regularly|updated|up to date)\\b`, "i");
/**
 * Whether the owner's own words on a goal, its requirement lines, ask for standing or repeated work (`STANDING`). A goal's text is often an
 * agent's: r3d's p6 "Fix the prod discover page, which errors for every source", written by the chat, was flagged three check-ins in a row.
 */
export const asksStanding = (goal: Pick<PlanItem, "requirements">): boolean => (goal.requirements ?? []).some(line => STANDING.test(line.text));
/**
 * Whether a goal's note names an active duty as its cover, as "<name> duty" or "duty <name>", quoted or not, such as chat-057a's p1: "The
 * existing Whole system duty in the AI harness developer environment chat plus this chat's check-in watch this goal" (kept since 10-16).
 */
export function namesDuty(note: string, duties: readonly DutyRef[]): boolean {
  const text = note.toLowerCase().replace(/["'\u201c\u201d\u2018\u2019]/g, "").replace(/\s+/g, " ");
  return duties.some(duty => {
    const name = duty.name.trim().toLowerCase().replace(/\s+/g, " ");
    return name.length >= 3 && (text.includes(`${name} duty`) || text.includes(`duty ${name}`));
  });
}
export const noDutyLine = (goals: readonly PlanItem[]): string =>
  `${plural(goals.length, "open goal")} (${goals.map(goal => `${goal.id} ${quote(goal.text)}`).join(", ")}) and no active duty: when the owner's ` +
  "words ask for standing work, add a daily duty for it with scripts/duties/add.ts (the owner's words, a goal, metrics and a precheck) yourself";
/** The board ops of a fold, in order: each move, then the goal's close with a note naming where its work lives now. A step in `left` moves first, by the check-in's own op. */
export function foldOps({ goal, duty, moves }: FoldGoal): BoardOp[] {
  const where = duty ? `the duty ${duty.id} "${duty.name}" runs this goal's work` : "its open steps ride other goals' jobs";
  const moved = moves.length ? `; ${moves.map(move => `${move.item.id} moved under ${move.home.id}`).join(", ")}` : "";
  return [...moves.map(move => ({ op: "plan_update" as const, id: move.item.id, parent: move.home.id })),
    { op: "plan_update", id: goal.id, status: "dropped", note: `Folded (c46), not done: ${where}${moved}.` }];
}
export const foldLine = (fold: FoldGoal): string => {
  const { goal, duty, moves, left } = fold;
  const ops = foldOps(fold).map(op => JSON.stringify(op));
  const close = ops.pop()!;
  return `${goal.id} ${quote(goal.text)}: ${duty ? `the duty ${duty.id} "${duty.name}" runs its work` : "every open step under it rides another goal's job"}. ` +
    (moves.length ? `Move ${moves.map(move => `${move.item.id} under ${move.home.id} (${move.why})`).join(", ")}: ${ops.join(", ")}. ` : "") +
    (left.length ? `${left.map(item => `${item.id} ${quote(item.text)}`).join(", ")} ${left.length > 1 ? "have" : "has"} no home on another goal: move ` +
      `${left.length > 1 ? "each" : "it"} under the goal its work belongs to with plan_update parent, or make it a goal of its own (parent null) after the close. ` : "") +
    `Then close the goal: ${close}`;
};

/** The no-progress check looks back this long. */
export const PROGRESS_MS = 60 * 60_000;
/**
 * No progress (owner 10-12: the check-in needs a code check that in the last hour either a checklist item turned
 * done or every open task is blocked, since work should keep moving). It passes when a plan item turned done
 * in the last PROGRESS_MS (its memo changed then and it is done now), or when every open step is held: blocked, waiting on an open For you todo,
 * waiting on purpose for a waitUntil still ahead, waiting on another thread (its owner, or a thread its waitFor names), or waiting on CI that
 * moves: a run its waitFor names is queued or running in the CI cache (`train`), or the release train it waits on moves (`trainMoves`). A
 * waitUntil that passed is not held. Launch main bro 10-13: from 10:50Z to 13:31Z every step the check-in listed as moving waited on its own
 * verify-dev run while the M1 Air runners slept (10:30Z to 13:35Z), such as p84 on 38378436903 and p75 on 38378422183. A goal moved when, in the last PROGRESS_MS, an open step's note under it gained a fact (`noteFacts`) or a step's job
 * sent the chat a message with a fact (`factsAt`, so an answer to a status ask with no fact is no move); its steps are not counted (launch main bro 10-12: p56's copy and p57's lane reads reported every 30 min with new page
 * and run counts, and three check-ins in a row flagged them). No verdict (null) until the chat's memory spans PROGRESS_MS. `moving` are the open
 * steps that are not held and whose goal did not move. A step whose wait names a plan item a live owner carries is held (`carried`). A step whose work waits in the Mac-wide turn queue is held (`queueHolds`), and so is a
 * step whose owner sleeps on a pending board.wake of any kind, a run, a time or a check (`asleepOwner`, the carrier rule d9's `unmovedSteps` reads).
 * Frontend bro 10-15: the 20:31, 20:46 and 21:02 KST check-ins read no_progress 1 for p145 alone, whose job slept on a wake for verify-dev run
 * 38724412490 from 20:01 KST while the run's jobs waited for pool-light and m1-air runners; the step's waitFor named no run. Until 11-03 only a
 * run wake held, and Prospect feature bro's 19:59, 20:14 and 20:29 KST check-ins read no_progress 1 for p290 alone, whose job "prospect posthog"
 * slept on a board.wake check for its fix reaching prod main, due by 00:00Z.
 * Finished work is progress before anyone closes its step (`finished`): an open item that looks done by a fact of the last PROGRESS_MS (its
 * duty metric met, its PRs merged), or a PR an open item names in its text or note that merged in that hour. Slack green guy 10-15: job email
 * confirm loss merged #258 at 10:57Z and its deploy was READY, p144 stayed doing until the check-in closed it at about 11:58Z, and the 11:18Z
 * check-in read no_progress 1.
 */
export interface NoProgress { moving: StepView[] }
/**
 * Whether a step's owner sleeps on a pending board.wake: its job's fact carries the wake (`JobFact.wake`, `withWakes`), or a session that owns
 * the step (`stepSessions`: its session id, or a job field that names a session) has one (`Movers.watches`). d9's `unmovedSteps` counts the same
 * sessions moving. A job that stopped with no wake still counts.
 */
const asleepOwner = (view: Pick<StepView, "item" | "owner">, { watches }: Pick<Movers, "watches">): boolean =>
  view.owner?.wake !== undefined || stepSessions(view.item, new Map()).some(session => watches?.has(session) === true);
export function noProgress(board: ChatBoard | null, views: readonly StepView[], memos: Readonly<Record<string, StepMemo>>, since: number,
  rows: readonly Pick<SessionRow, "id" | "name" | "archived">[], self: ReadonlySet<string>, now: number, train?: Train,
  queued: ReadonlyMap<string, unknown> = new Map(),
  finished: { done: readonly DoneReason[]; prs: ReadonlyMap<string, PrState> } = { done: [], prs: new Map() }, movers: Pick<Movers, "steps" | "watches"> = {}): NoProgress | null {
  if (now - since < PROGRESS_MS) return null;
  const recentMs = (at: number | undefined): boolean => (at ?? 0) >= now - PROGRESS_MS;
  let done = finished.done.some(found => recentMs(found.at));
  walkItems(board?.plan ?? [], item => {
    if (item.status === "done" && recentMs(memos[item.id]?.doneAt)) done = true;
    if (OPEN.has(item.status) && prNumbers(`${item.text}\n${item.note ?? ""}`).some(pr => recentMs(finished.prs.get(pr)?.mergedAt))) done = true;
  });
  if (done) return null;
  const held = (view: StepView): boolean => view.item.status === "blocked" || view.cls === "foryou" || Date.parse(view.item.waitUntil ?? "") > now ||
    (!view.mine && view.owner?.key.startsWith("thread:") === true) || waitTarget(view.item.waitFor, rows, self) !== undefined ||
    namedRuns(view.item, train).some(run => run.running) || asleepOwner(view, movers) ||
    (train !== undefined && trainMoves(view.item, train, now)) || queueHolds(view, queued, rows, self) || carried(view.item, movers);
  const recent = (at: number | undefined): boolean => (at ?? 0) >= now - PROGRESS_MS;
  const goalOf = (view: StepView): string => view.goal?.id ?? view.item.id;
  const moved = new Set(views.filter(view => recent(memos[view.item.id]?.factsAt) || recent(view.owner?.lastMessage?.factsAt)).map(goalOf));
  const moving = views.filter(view => !held(view) && !moved.has(goalOf(view)));
  return moving.length ? { moving } : null;
}
export const noProgressLine = ({ moving }: NoProgress): string => `No plan item was done in the last hour and ${plural(moving.length, "open step")} ` +
  `${moving.length === 1 ? "is" : "are"} not blocked (${moving.slice(0, 8).map(view => `${view.item.id} ${quote(view.item.text)} ${view.cls}`).join(", ")}` +
  `${moving.length > 8 ? `, and ${moving.length - 8} more` : ""}): move one in this run (finish or close a step on evidence, start or chase its job), ` +
  "or block it with the exact thing that unblocks it; waiting is not progress";

/** A waitUntil that passed this long ago is a stale step (c44: steps still waiting 30 h after a fleet outage ended their slots). */
export const STALE_STEP_MS = 24 * 60 * 60_000;
/**
 * An open plan item whose record is stale (c44): its waitUntil passed more than STALE_STEP_MS ago, or the job its `job` names (a subagent, not a
 * thread) ended more than one check-in interval (`everyMs`) ago and the item has not changed since (`changedAt`, which the precheck takes from
 * `recordedAt`: a note that gained a fact is a change, a restamped clock is not). A waitUntil still ahead is a planned wait, so
 * a job that idles under one is not stale. Nor is a job that ended under a wait on a release path that moves (`movesOnPath`, with `rows`
 * and the release `train`). VP of CI 10-14, p25, p26, p30, p110 and p134 wait for "Fable's 'released'; then promote gates rework pushes ...
 * fresh and lands it", and their job went idle at 20:07Z on purpose while Fable held every runner for the land 34 critical set. A job that
 * ended under its own planned clock still owes the step a record (c44, p51's "promote 7 rerun at 04:50Z, read-back about 05:35Z"). Nor is a
 * job whose next turn waits in the Mac-wide turn queue (`JobFact.queued`): it runs once a slot frees. Any open item counts, a goal or a step
 * with open steps under it too. Board order.
 */
export interface StaleStep { item: PlanItem; why: string }
export function staleSteps(board: ChatBoard | null, facts: readonly JobFact[], changedAt: (item: PlanItem) => number, self: ReadonlySet<string>,
  everyMs: number, now: number, rows: readonly Pick<SessionRow, "id" | "name" | "archived">[] = [], train?: Train): StaleStep[] {
  const stale: StaleStep[] = [];
  walk(board?.plan ?? [], item => {
    if (!OPEN.has(item.status)) return;
    const until = Date.parse(item.waitUntil ?? "");
    if (Number.isFinite(until) && now - until > STALE_STEP_MS) {
      stale.push({ item, why: `its waitUntil ${localTime(until)} passed ${ago(now - until)} ago` });
      return;
    }
    const job = planJob(item.job);
    const owner = job === undefined || self.has(job) ? undefined : ownerFact(facts, job);
    if (!owner || owner.key.startsWith("thread:") || owner.state === "working" || owner.activityAt === undefined || until > now || owner.queued) return;
    if (movesOnPath(item, train, rows, self, now)) return;
    const end = owner.activityAt;
    if (end > changedAt(item) && now - end > everyMs) {
      stale.push({ item, why: `job ${owner.name} ${owner.cancelled ? "was cancelled" : owner.state === "failed" ? "failed" : "ended"} ${ago(now - end)} ago and the step has not changed since` });
    }
  });
  return stale;
}
export const staleLine = ({ item, why }: StaleStep): string => `${item.id} ${quote(item.text)} ${item.status}: ${why}; update it or close it in this run`;

/** The whole-word, case-insensitive pattern of a phrase: its words joined by spaces or hyphens, a plural `s` allowed at the end. */
const phrasePattern = (phrase: string): RegExp | null => {
  const words = phrase.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return words ? new RegExp(`(?<![\\p{L}\\p{N}])${words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s-]+")}s?(?![\\p{L}\\p{N}])`, "iu") : null;
};
/** The first topic the text names as whole words, or undefined. */
export function matchTopic(text: string, topics: readonly string[]): string | undefined {
  return topics.find(topic => phrasePattern(topic)?.test(text) === true);
}
/**
 * The names a handoff's `to` goes by: each comma-separated name in it, with and without its parenthesis ("ops guy (+observability)" is also
 * "ops guy"); session ids and `thread:` links are left to `namesTarget`.
 */
const targetNames = (to: string): string[] => {
  const bare = to.replace(/\bthread:\S+|[0-9a-f]{8}-[0-9a-f-]{20,}/gi, " ");
  return [...new Set([...bare.split(","), ...bare.replace(/\([^)]*\)/g, " ").split(",")].map(name => name.replace(/\s+/g, " ").trim()).filter(name => name.length >= 3))];
};
/** Whether a text names a handoff's target: one of its names as whole words, or a session id that `to` holds. */
export function namesTarget(text: string | undefined, to: string): boolean {
  if (!text) return false;
  const ids = to.match(/[0-9a-f]{8}-[0-9a-f-]{20,}/gi) ?? [];
  return ids.some(id => text.includes(id)) || targetNames(to).some(name => phrasePattern(name)?.test(text) === true);
}
/** Whether the chat (its session id and name, `self`) is a handoff's target, so the work is its own: `to` holds its id, or they share a name. */
export function isHandoffTarget(to: string, self: readonly string[]): boolean {
  const names = new Set(targetNames(to).map(name => name.toLowerCase()));
  return self.some(own => own.trim() !== "" && (to.includes(own.trim()) && /^[0-9a-f]{8}-[0-9a-f-]{20,}$/i.test(own.trim()) ||
    targetNames(own).some(name => names.has(name.toLowerCase()))));
}
/** A step that says its work was already handed off ("handed off to ops guy", "handed over"). */
const HANDED_OFF = /\bhanded[\s-]*(?:it\s+|this\s+)?(?:off|over)\b|\bhanded\s+to\b/i;

/**
 * CI work, named as the capital word CI in a step's text or in the text of an item above it. A handoff whose topics do not name CI never
 * takes it: c13 gives CI to the VP of CI, and c36's "health check" (local uptime of the wiki, the frontend app, Convex and the crawler API)
 * flagged its CI health check steps p37, p69 and p70 on every run from 10-10 to 10-12. 95bed8a's `with` words were meant to stop that,
 * but the ledger entry never got them.
 */
const CI_WORK = /\bCI\b/;
/**
 * A topic named only as the place where checks run: "the M1 Air checks pass", "the M1 Air runner", "CI on the M1 Air". slack green's p113
 * ("Owner-approved PRs merge once the M1 Air checks pass, ...") gates merges on the PR checks that run on the Air, and c7 flagged it in 3
 * check-ins in a row (10-13). A step that also names machine work (an install, a restart, a cleanup, memory, disk or a service) keeps it.
 */
const RUNS_ON = "\\b(?:CI|checks?|tests?|probes?|jobs?|runs?|builds?)(?:\\s+(?:pass(?:es)?|runs?|green|queued))?\\s+on\\s+(?:the\\s+)?";
const RUN_BY = "(?:'s)?\\s+(?:CI|PR\\s+checks?|checks?|runners?|probes?|tests?)\\b";
const MACHINE_WORK = /\b(?:install|uninstall|restart|reboot|clean|free|kill|upgrade|disk|memory|swap|service|launchd)/i;
/** A topic that names a machine ("M1 Air", "this Mac"), not a kind of work ("uptime" in "uptime checks" is the work). */
const MACHINE = /\b(?:air|mac)$/i;
const withoutCheckHosts = (text: string, topics: readonly string[]): string => MACHINE_WORK.test(text) ? text : topics.reduce((rest, topic) => {
  const pattern = MACHINE.test(topic) ? phrasePattern(topic)?.source : undefined;
  return pattern ? rest.replace(new RegExp(`${RUNS_ON}${pattern}|${pattern}${RUN_BY}`, "giu"), " ") : rest;
}, text);
/**
 * A one-word resource topic ("swap", "memory", "load", "disk", "CPU") that also has a plain meaning: launch main bro's p93 "Swap the 196
 * renamed Watchlist usernames to their new Instagram usernames" swaps data, and c7's "swap" flagged it in 3 check-ins in a row (10-14). It is
 * machine work only when the step also names a machine (a machine topic of the rule, this Mac, a MacBook) or pairs the word with what it
 * measures ("swap usage", "memory pressure", "load average", "disk space").
 */
const RESOURCE = /^(?:swap|memory|load|disk|cpu)$/i;
const MAC = /\b(?:this|the)\s+Mac\b|\bMacBook|\bMac\s+mini\b/i;
const machineTopics = (text: string, topics: readonly string[]): readonly string[] =>
  MAC.test(text) || matchTopic(text, topics.filter(topic => MACHINE.test(topic))) !== undefined ? topics : topics.filter(topic => !RESOURCE.test(topic.trim()) ||
    new RegExp(`(?<![\\p{L}\\p{N}])${topic.trim()}[\\s-]+(?:usage|use|used|pressure|average|space|files?|memory|full)(?![\\p{L}\\p{N}])`, "iu").test(text));
/**
 * A step that changes code is its chat's own work: its text, note or waitFor names a CI run id, a probe, a land, a migration or a commit, or
 * its text opens with Fix, Build or Ship and names a code target. Crawler VP's p139 "Fix the crawler API health check stalling on slow internal
 * queries" (10-13, waits on CI runs and land 34) fixes the code behind /health, and c36's "health check" flagged it. A hand-off topic still takes
 * such a step when its text is about operating or watching that thing (run, watch, monitor, measure, page, restart, clean up).
 */
const CODE_MARK = /\b\d{9,}\b|\bprobes?\b|\bland(?:s|ed|ing)?\b|\bmigrations?\b|\bcommits?\b|\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/i;
const CODE_FIX = /^\s*(?:fix|build|ship)\b/i;
const CODE_TARGET = /\b(?:handlers?|quer(?:y|ies)|endpoints?|routes?|functions?|code|schema|modules?|workers?)\b/i;
const OPERATES = /\b(?:runs?|running|restart|reboot|(?:un)?install|clean|free|kill|upgrade|reruns?|watch(?:es|ing)?|monitor(?:s|ing)?|measur(?:e|es|ed|ing)|operat(?:e|es|ing)|ping(?:s|ing)?|pag(?:e|es|ing)|on[\s-]call|keep\s+\S+(?:\s+\S+)?\s+up)\b/i;
const codeWork = (item: PlanItem): boolean => !OPERATES.test(item.text) &&
  ((CODE_FIX.test(item.text) && CODE_TARGET.test(item.text)) || CODE_MARK.test(`${item.text}\n${item.note ?? ""}\n${item.waitFor ?? ""}`));
/**
 * The environments a text names: prod, staging, or local (local, locally, localhost, 127.0.0.1, a dev server). Crawler VP's p146 "... works on
 * prod, and deploys and the health check keep the API up" names prod, so c36's local uptime handoff does not take it (10-19).
 */
const ENV_PATTERNS: readonly (readonly [Environment, RegExp])[] = [
  ["prod", /\b(?:prod|production)\b/i],
  ["staging", /\b(?:staging|stg)\b/i],
  ["local", /\blocal(?:ly|host)?\b|\b127\.0\.0\.1\b|\bdev[\s-]+servers?\b/i],
];
export const namedEnvironments = (text: string): Environment[] => ENV_PATTERNS.flatMap(([env, pattern]) => pattern.test(text) ? [env] : []);
/** An open plan item whose work belongs to another thread by a ledger handoff: the rule, and the topic its text or note names. */
export interface ScopeMiss { item: PlanItem; rule: HandoffRule; topic: string }
/**
 * The open plan items of a chat (session id and name in `self`) that belong to another thread (correction c7, owner 10-09: machine management goes to
 * ops guy and never runs in another chat): the text names a handoff topic as whole words, inside the handoff's scope (its `with` words and
 * its `env`, read from the item or the nearest item above it that names an environment). Not in the target chat itself, and not an item that
 * says it was handed off, or whose owner or `waitFor` names the target. An item that matches covers the items under it. Board order.
 */
export function scopeMisses(board: ChatBoard | null, rules: readonly HandoffRule[], self: readonly string[]): ScopeMiss[] {
  const mine = rules.filter(rule => !isHandoffTarget(rule.to, self));
  const misses: ScopeMiss[] = [];
  const visit = (item: PlanItem, underCi: boolean, above: readonly Environment[]) => {
    const ci = underCi || CI_WORK.test(item.text);
    const own = namedEnvironments(item.text);
    const env = own.length ? own : above;
    if (OPEN.has(item.status) && !codeWork(item)) {
      const text = `${item.text}\n${item.note ?? ""}`;
      for (const rule of mine) {
        // Only the step's own text says what the work is; a note names machines as context (VP of CI 10-09: p56 "CI dashboard" flagged for
        // "swap" in its note; a crawler thread 10-10: five crawler builds flagged for "runner-a", the CI runner their land queued on).
        const topic = matchTopic(withoutCheckHosts(item.text, rule.topics), machineTopics(item.text, rule.topics));
        if (topic === undefined) continue;
        if (rule.with?.length && matchTopic(item.text, rule.with) === undefined) continue;
        if (rule.env?.length && !env.some(name => rule.env?.includes(name))) continue;
        if (ci && !rule.topics.some(topic => CI_WORK.test(topic.toUpperCase()))) continue;
        if (HANDED_OFF.test(text) || namesTarget(item.waitFor, rule.to) || namesTarget(stepOwner(item), rule.to)) return;
        misses.push({ item, rule, topic });
        return;
      }
    }
    item.children.forEach(child => visit(child, ci, env));
  };
  (board?.plan ?? []).forEach(goal => visit(goal, false, []));
  return misses;
}
/** The line for a step that belongs to another thread. */
export const scopeLine = ({ item, rule }: ScopeMiss): string =>
  `${item.id} ${quote(item.text)} belongs to ${rule.to} (correction ${rule.correction}): hand it off with a message to that thread and remove it from this plan`;
/** A wait that stays the same this long is stalled. */
export const STALL_MS = 2 * 60 * 60_000;
/**
 * An open step that sits on a passive wait (c23 reopened, owner 10-09 via stripe and payments: duties should push these): it waits
 * (a waitFor, a waitUntil, or a thread owner), nobody is on it now (not live, not For you), and its wait has stayed the same for STALL_MS, or its
 * waitUntil was pushed later more than once. `why` says which. A waitUntil still ahead and never moved is a planned wait unless the step also
 * waits on a thread or on CI, a land, a release or a pin; `rows` and `self` find a thread its waitFor names (`waitTarget`). A step that waits on a
 * release `train` that moves (`trainMoves`, no thread named) is not stalled, as it is not blocked_on_others (Crawler VP 10-13, p47 "land 34 on
 * staging ..." read "act on it in this run" at 19:38, 20:12 and 20:59 while land 33 and promote 9 ran). The check-in precheck also drops each
 * step `blockedOnOthers` flags: that line names the blocker and the action, and one step gets one finding. A step that someone moves from
 * outside the chat's jobs (`outsideMover`: a board.wake or a turn in pi-pool's queue) is not stalled either, and neither is a step whose wait
 * names a plan item that a live owner carries (`carried`), as its end state reads it moving. chat-2572 10-24: p8 and p10 waited on p6, whose
 * release job was live, and stalled_steps told 8 and 5 check-ins in a row to act on them, so the 07:43Z job moved both under p6 and named an
 * unrelated CI probe run in their notes.
 */
export interface StalledStep { view: StepView; why: string }
/**
 * A step whose waitFor names a CI run id and whose note says another thread holds, orders or cancelled that run (api portal vp 10-13, p4:
 * "Fable's land-33 hold keeps runs outside land 33 off CI", "Fable's land-34 order reruns ... this run second"). Its waitUntil moves when that
 * thread's plan moves, so `blockedOnOthers` counts it and `stalledSteps` does not; a step that pushes its own waitUntil with no hold named still stalls.
 */
const RUN_ID = /\b\d{9,}\b/;
const HOLD = /\b(?:hold|holds|held|holding|queued\s+behind|cancell?ed\s+by)\b|(?<!\bin\s)\border\b/i;
const heldRun = (item: PlanItem): boolean => RUN_ID.test(item.waitFor ?? "") && HOLD.test(item.note ?? "");
/** Whether a step's wait names a plan item that a live owner carries (`stepCarrier`), so the step moves when that work lands. */
const carried = (item: PlanItem, { steps }: Pick<Movers, "steps">): boolean => steps !== undefined && stepCarrier(item, steps) !== undefined;
export function stalledSteps(views: readonly StepView[], memos: Readonly<Record<string, StepMemo>>, rows: readonly Pick<SessionRow, "id" | "name" | "archived">[],
  self: ReadonlySet<string>, now: number, train?: Train, movers: Movers = {}): StalledStep[] {
  return views.flatMap(view => {
    const { item } = view;
    const waits = item.waitFor !== undefined || item.waitUntil !== undefined || view.owner?.key.startsWith("thread:") === true;
    // A wait the CI cache shows over (`greenLater`) is wait_met's to act on, so the step gets one finding.
    if (!waits || view.cls === "live" || view.cls === "foryou" || view.cls === "parked" || heldRun(item) || greenLater(item, train)) return [];
    if (movesOnPath(item, train, rows, self, now) || outsideMover(view, movers, rows, self, now) || carried(item, movers)) return [];
    const memo = memos[item.id];
    const untils = memo?.untils ?? [];
    const pushes = untils.filter((until, index) => index > 0 && Date.parse(until) > Date.parse(untils[index - 1]!)).length;
    const since = memo?.waitAt ?? view.changedAt;
    if (pushes >= 2) return [{ view, why: `its waitUntil was pushed later ${pushes} times` }];
    // A fixed date still ahead, never moved, is a planned wait, not a stall (10-10, p168: a 2-day audit window), unless the step also waits on
    // someone to chase: a thread owner, or a waitFor naming CI, a land, a release, a pin or a thread. The 2 h rule is for waits with no date,
    // a passed date, and those.
    const chase = view.owner?.key.startsWith("thread:") === true || othersWord(item.waitFor) !== undefined || waitTarget(item.waitFor, rows, self) !== undefined;
    if (!chase && pushes === 0 && Date.parse(item.waitUntil ?? "") > now) return [];
    return now - since > STALL_MS ? [{ view, why: `it has waited on the same thing for ${ago(now - since)}` }] : [];
  });
}
export const stalledLine = ({ view, why }: StalledStep): string => {
  const on = view.item.waitFor !== undefined ? `waits for ${quote(view.item.waitFor)}` : view.item.waitUntil !== undefined ? `waits until ${localTime(Date.parse(view.item.waitUntil))}`
    : `waits on ${view.owner ? ownerLabel(view.owner) : "its owner"}`;
  return `${view.item.id} ${quote(view.item.text)} ${on} and ${why}: act on it in this run`;
};

/** A step blocked on others this long with no live job needs a fix job (W56). */
export const BLOCKED_MS = 60 * 60_000;
/** Words in a step's waitFor that name a blocker outside the chat: CI, a land, promote or release, a pin, or another thread. */
const OTHERS = /\b(?:ci|github actions|land(?:\.yml)?|promote(?:\.yml)?|release(?: queue| train| owner)?|pin(?:ned)?|threads?)\b/i;
/** The OTHERS word in a waitFor or note, read with its paths and dated folder names left out; undefined when there is none. */
const othersWord = (text: string | undefined): string | undefined =>
  text ? OTHERS.exec(text.split(/\s+/).filter(token => !pathLike(token)).join(" "))?.[0] : undefined;
/**
 * An open step blocked on CI, the release queue or another thread with nobody fixing it (W56, owner 10-10: when CI or the like blocks
 * a step, work out how to fix it and get involved): it waits (a waitFor, or blocked), its waitFor names such a blocker or another thread, it has not changed for BLOCKED_MS, and no job of it is working (an owner thread whose heartbeats keep it
 * live works, `liveThreads`). The step's own owner thread is never its blocker; a CI run id its waitFor names is named as the blocker. A step an open For you todo or
 * the owner's own sign-in prompt holds (`ownerHold`, whatever its class) waits on the owner, not on others (AI harness 10-12: p288 on t41 and p277 on t42 read as blocked on a release and on SEO guy). A step parked on
 * schedule or on a release train that moves (`parkedWait`) is not blocked yet, and neither is a step whose owner or blocker thread sleeps on a
 * board.wake the service still owes (`asleep`; launch main bro 10-14: "release driver thread is idle" on p53 and p75 while the release driver
 * waited on its 14:40Z wake). `on` names the blocker.
 */
export interface BlockedStep { view: StepView; on: string }
/** How long past its planned end a parked-on-schedule wait may sit before it counts as blocked (owner's brief 10-13 for frontend bro p100). */
export const PLANNED_END_GRACE_MS = 30 * 60_000;
const CLOCK_Z = /\b([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?Z\b/g;
/**
 * A clock a note names as an end: "until about 00:15Z", "03:15Z at the latest", or an ETA, "ETA 23:30Z to 00:30Z" or "ETA ~22:00Z", whose
 * later clock counts.
 */
const END_CLOCK = /\buntil\s+(?:about\s+|around\s+|roughly\s+)?(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?Z\b|\b(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?Z\b\s+at\s+the\s+latest\b|\bETA\b[^.\d]{0,24}(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?Z\b(?:\s*(?:to|-)\s*~?\s*(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?Z\b)?/gi;
/** Each HH:MMZ in `text` as the instant nearest `at` (within 12 h either side). */
const clocksNear = (text: string, at: number): number[] => [...text.matchAll(CLOCK_Z)].map(([, hours, minutes]) => {
  const day = new Date(at);
  const same = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), Number(hours), Number(minutes));
  return [same - 86_400_000, same, same + 86_400_000].reduce((best, time) => Math.abs(time - at) < Math.abs(best - at) ? time : best);
});
/**
 * When a step's wait is planned to end (frontend bro 10-13, p100: "Fable's land-33 hold until about 00:15Z, then reruns of r12 and r13"): the
 * latest HH:MMZ its waitFor names, or an "until HH:MMZ", "HH:MMZ at the latest" or "ETA HH:MMZ to HH:MMZ" (frontend bro 10-13, p86 and p101:
 * "After Fable's 'released' (ETA 23:30Z to 00:30Z)") in its note, read near the step's last change; else its waitUntil. A note's other clock
 * times are when it was written or something was seen ("At 23:00Z, 7 of 10 jobs ... were green"), not an end. Undefined when the step names no
 * end.
 */
export function plannedEnd(item: PlanItem, changedAt: number): number | undefined {
  const ends = [...(item.note ?? "").matchAll(END_CLOCK)].flatMap(([end]) => clocksNear(end, changedAt));
  const named = [...clocksNear(item.waitFor ?? "", changedAt), ...ends];
  if (named.length) return Math.max(...named);
  const until = Date.parse(item.waitUntil ?? "");
  return Number.isFinite(until) ? until : undefined;
}
/**
 * How long the release path may show no run in progress and none ending before a step that waits on it counts as blocked (`trainMoves`):
 * the longest gap between two runs of one land in the CI cache, land 33's cancelled run 38333450774 (ended 10-13 02:10:04Z) to its next run
 * 38344244507 (03:58:53Z), 1 h 49 min, rounded up.
 */
export const TRAIN_IDLE_MS = 110 * 60_000;
const LAND_REF = /\bland[\s-]+(\d+[a-z]?)\b/gi;
const RUN_IDS = /\b\d{9,}\b/g;
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
/**
 * What a wait names on the release path: a CI run id, a ci/ ref, a probe, a land or promote by number, the go push, or the release owner's hold
 * or release word ("Hold11", "land 34's hold B", "the land-34 critical loop", "the critical set", "Fable's 'released'", "Fable's release of the
 * land 34 loop"). Crawler VP 10-14, p18: "PROBE B r14 green and in land 35 (p82), then the native host checks, a new R0 manifest and a lane
 * window" names a probe and a land with no run yet.
 */
const RELEASE_PATH = new RegExp([/\b\d{9,}\b/, /\bci\/[\w.-]/, /\bprobes?\b/, /\b(?:land|promote)[\s-]+\d+[a-z]?\b/, /\bgo\s+push\b/, /\bhold\s*\d*\b/,
  /\bloop\b/, /\bcritical\s+(?:set|famil(?:y|ies))\b/, /['"\u2018\u2019\u201c\u201d]released['"\u2018\u2019\u201c\u201d]/,
  /\brelease\s+of\s+the\b[^.;]{0,40}?\b(?:loop|hold|critical\s+set)\b/].map(part => part.source).join("|"), "i");
/** Whether a step's waitFor (its note when it has none) names the release path (`RELEASE_PATH`). */
const onReleasePath = (item: Pick<PlanItem, "waitFor" | "note">): boolean => RELEASE_PATH.test(item.waitFor ?? item.note ?? "");
/**
 * Whether a release-path run the step names failed: the newest run of a land (or of promote) its waitFor or note names (by "land 33" or by a
 * land run id), or a run its waitFor names that the CI cache has, while none of the runs it names is queued or running.
 */
function namedRunFailed(item: PlanItem, train: Train): boolean {
  const text = `${item.waitFor ?? ""} ${item.note ?? ""}`;
  const keys = new Set([...[...text.matchAll(LAND_REF)].map(([, land]) => land!.toLowerCase()),
    ...[...text.matchAll(RUN_IDS)].flatMap(([id]) => train.runs.filter(run => run.id === id).map(run => run.key))]);
  for (const key of keys) {
    const newest = train.runs.filter(run => run.key === key).reduce<TrainRun | undefined>((best, run) => !best || run.createdAt > best.createdAt ? run : best, undefined);
    if (newest && !newest.running && FAILED.has(newest.conclusion ?? "")) return true;
  }
  const runs = namedRuns(item, train);
  return runs.length > 0 && !runs.some(run => run.running) && runs.some(run => FAILED.has(run.conclusion ?? ""));
}
/**
 * Whether a step waits on a release path that moves. One rule since 10-14, in place of eight special cases from 10-13 and 10-14 (a land wait
 * rode only land and promote runs, a hold wait also the critical set's ci/ runs, a 'released' wait had no land number, and so on): the step's
 * waitFor (its note when it has none) names the release path (`onReleasePath`), no run it names failed (`namedRunFailed`), and a release run
 * is in progress or ended within TRAIN_IDLE_MS. A release run is a land or promote run, a run on a land branch (`parseTrain`), or a run on any
 * ci/ branch, where the release owner's loop runs the next land's critical set as verify-dev probes and cancels every other run that wants a
 * runner. A running land or promote run counts as moving when the cache last read it; a ci/ run counts by its own update time and only when
 * it was not cancelled, so a run the cache still lists as queued from hours before does not keep a stalled path moving. A move after `now`
 * (a cache read later than the check-in, as in a replay) is no move yet.
 *
 * Crawler VP 10-14, p18 waits for "PROBE B r14 green and in land 35 (p82), ...": land 35 had no run, the last land or promote run had ended
 * at 10:16:45Z, and the check-ins at 22:21Z, 22:36Z and 22:51Z flagged it blocked_on_others while the land-34 critical loop's ci/ runs went
 * green (ci/queue-cuts-t10 at 21:54Z, ci/census-nullroot-20261013-r6 at 21:44Z). A note that only mentions a land (VP of CI's p120: "checks
 * moved into checks.yml in land 33") does not put a waitFor on the path.
 */
export function trainMoves(item: PlanItem, train: Train, now: number): boolean {
  if (!onReleasePath(item) || namedRunFailed(item, train)) return false;
  const probes = [...train.all?.values() ?? []].filter(run => run.ref?.startsWith("ci/") && run.conclusion !== "cancelled");
  const moves = [...train.runs.map(run => run.running ? train.readAt : run.updatedAt), ...probes.map(run => run.updatedAt)];
  return moves.some(at => at <= now && now - at <= TRAIN_IDLE_MS);
}
/**
 * Whether a step's wait is parked, so it is not blocked_on_others: its `plannedEnd` plus PLANNED_END_GRACE_MS is still ahead, or it names no thread and waits on a release path that moves (`movesOnPath`).
 */
export function parkedWait(item: PlanItem, changedAt: number, now: number, train: Train | undefined,
  rows: readonly Pick<SessionRow, "id" | "name" | "archived">[], self: ReadonlySet<string>): boolean {
  return now <= (plannedEnd(item, changedAt) ?? -Infinity) + PLANNED_END_GRACE_MS || movesOnPath(item, train, rows, self, now);
}
/** Whether a step that names no thread waits on a release path that moves (`trainMoves`): not blocked_on_others, stalled or stale. */
export const movesOnPath = (item: PlanItem, train: Train | undefined, rows: readonly Pick<SessionRow, "id" | "name" | "archived">[], self: ReadonlySet<string>,
  now: number): boolean => train !== undefined && waitTarget(item.waitFor, rows, self) === undefined && trainMoves(item, train, now);
/** A run id after these words names an older run a newer one replaced ("run 38414020573 (sup 38408618643)"), not the wait. */
const REPLACED_RUN = /\b(?:sup|supersedes|superseded|replaces|replaced)\s+(?:run\s+)?\d{9,}\b/gi;
/** The runs a step's waitFor names that the CI cache knows (`Train.all`), in the order it names them. */
export function namedRuns(item: Pick<PlanItem, "waitFor">, train: Train | undefined): CiRun[] {
  const text = (item.waitFor ?? "").replace(REPLACED_RUN, " ");
  return [...text.matchAll(RUN_IDS)].flatMap(([id]) => { const run = train?.all?.get(id!); return run ? [run] : []; });
}
/**
 * The cancelled run a step waits on, when no run its waitFor names is queued or running. A cancelled run never turns green, so nothing outside
 * the chat moves the step: it must rerun the run, push fresh and name the new run, or wait on the hold that cancelled it.
 */
export function deadRun(item: Pick<PlanItem, "waitFor">, train: Train | undefined): CiRun | undefined {
  const runs = namedRuns(item, train);
  return runs.some(run => run.running) ? undefined : runs.find(run => run.conclusion === "cancelled");
}
/**
 * Whether the Mac-wide turn queue holds a step's work (`pi-pool queue --json`): its owner's turn waits for a working slot, the chat's own turn
 * does for a step the chat owns, or the turn of the thread its waitFor names does. That work starts once a slot frees, as a turn the pool holds
 * until its account slot does (`poolHolds` in chat-recovery.ts), so the step is neither blocked_on_others, a stale step nor no progress.
 */
export function queueHolds(view: Pick<StepView, "item" | "owner" | "mine">, queued: ReadonlyMap<string, unknown>,
  rows: readonly Pick<SessionRow, "id" | "name" | "archived">[], self: ReadonlySet<string>): boolean {
  if (view.owner?.queued !== undefined || (view.mine && [...self].some(id => queued.has(id)))) return true;
  const target = queued.size ? waitTarget(view.item.waitFor, rows, self) : undefined;
  return target !== undefined && queued.has(target.id);
}
export function blockedOnOthers(views: readonly StepView[], rows: readonly Pick<SessionRow, "id" | "name" | "archived">[], self: ReadonlySet<string>, now: number,
  train?: Train, queued: ReadonlyMap<string, unknown> = new Map(), asleep: ReadonlySet<string> = new Set(), todos: readonly HoldingTodo[] = [],
  movers: Pick<Movers, "steps"> = {}): BlockedStep[] {
  return views.flatMap(view => {
    const { item, owner } = view;
    // A wait on a plan item that a live owner carries is on that owner, not blocked (chat-2572 10-24: p8 and p10 read "blocked on release for
    // 18 h" while p6's release job was live).
    if (carried(item, movers)) return [];
    // A step an open For you todo holds waits on the owner even when `stepClass` reads it live first, for an owner thread active in the last
    // STEP_STALE_MS (vent 10-21, p7 waits for "t13 answer from the owner ..." and read "blocked on promote for 3 d" in 10 check-ins in a row).
    if ((item.waitFor === undefined && item.status !== "blocked") || owner?.state === "working" || view.cls === "parked" || view.cls === "foryou" ||
      ownerHold(item, todos) !== undefined || now - view.changedAt <= BLOCKED_MS || parkedWait(item, view.changedAt, now, train, rows, self) || queueHolds(view, queued, rows, self)) return [];
    // The step's own owner thread is never its blocker (Crawler VP 10-13, p147 read "blocked on the meta ads thread", its owner); a thread its
    // waitFor names is.
    const thread = waitTarget(item.waitFor, rows, self);
    // A blocker thread asleep on a board.wake the service still owes (`asleep`, session ids) is on it until the wake is due, as an owner is.
    if (thread && asleep.has(thread.id)) return [];
    // A step on a cancelled run waits on nobody (api portal vp 10-13, p9, p12 and p14 read "blocked on CI run ..." at 23:07 KST for runs Fable's
    // land-34 loop cancelled at 13:55Z); `deadRunWaits` flags it.
    if (!thread && deadRun(item, train)) return [];
    const run = RUN_ID.exec(item.waitFor ?? "")?.[0];
    // The blocker word comes from the waitFor alone: a note tells what happened ("Prod after promote 17: /app/welcome 200" on vent's p7), not
    // what the step waits on.
    const word = othersWord(item.waitFor) ?? (heldRun(item) ? "a CI run another thread holds" : undefined);
    const on = thread ? `the ${clip(thread.name, 40)} thread` : word && run ? `CI run ${run}${heldRun(item) ? ", which another thread holds" : ""}` : word;
    return on ? [{ view, on }] : [];
  });
}
export const blockedLine = ({ view, on }: BlockedStep, now: number): string => {
  const { item, owner } = view;
  const job = owner ? `${ownerLabel(owner)} is ${ownerState(owner)}` : "no job works on it";
  return `${item.id} ${quote(item.text)} is blocked on ${on} for ${ago(now - view.changedAt)} and ${job}: find out why and start a job that fixes the ` +
    "blocker, or send the blocker's owner a concrete patch";
};

/**
 * The two hard gates as the check-in sees them (W50): `go_waiting` a go-needed step that has not started and has no owner go (`todo` the open
 * todo that asks for it, if any); `go_missing` a go-needed step at work (doing, or its job working) with no owner go; `requirements_missing` a
 * goal with a Build step doing whose requirements check fails (`reason`); `merges_without_go` a merge or default-branch push step done with no
 * owner go that names its PR or push (c49), a repo rule breach. The board refuses these moves for the agent; an older board, a go flag set on a step already at work, or an owner
 * answer that later took the go back can still hold them. The board is the record: no GitHub call. A prod release of the product done with
 * no owner go (`releaseStep`, c269) counts as `merges_without_go` too, once `doneAt` says the check-in saw it turn done after c269; three
 * promote steps on the live boards of 11-30 were done in October under c74 and are no breach.
 */
export type GateFinding =
  | { kind: "go_waiting"; item: PlanItem; todo?: OwnerTodo }
  | { kind: "go_missing"; item: PlanItem }
  | { kind: "requirements_missing"; item: PlanItem; step: PlanItem; reason: string }
  | { kind: "merges_without_go"; item: PlanItem };
export function gateFindings(board: ChatBoard | null, facts: readonly JobFact[], active?: ReadonlySet<string>, doneAt?: (item: PlanItem) => number | undefined): GateFinding[] {
  if (!board) return [];
  const found: GateFinding[] = [];
  const failing = new Set<string>();
  const shipped = (item: PlanItem): boolean => mergeStep(item.text) || (releaseStep(item.text) && (!doneAt || (doneAt(item) ?? 0) >= C269_AT));
  const visit = (items: readonly PlanItem[], above: PlanItem[]) => {
    for (const item of items) {
      if (item.status === "done" && shipped(item) && needsGo(item) && !stepGo(board, item)) found.push({ kind: "merges_without_go", item });
      if (needsGo(item) && OPEN.has(item.status) && !stepGo(board, item)) {
        if (item.status === "doing" || ownerOf(item, facts)?.state === "working") found.push({ kind: "go_missing", item });
        else if (parkedBy(item, active) === undefined) {
          const todo = board.todos.find(entry => !entry.done && coversStep(entry, item));
          found.push({ kind: "go_waiting", item, ...(todo ? { todo } : {}) });
        }
      }
      if (item.status === "doing" && isBuildStep(item)) {
        const goal = buildGoal(item, above);
        const reason = requirementGaps(goal);
        if (reason && !failing.has(goal.id)) { failing.add(goal.id); found.push({ kind: "requirements_missing", item: goal, step: item, reason }); }
      }
      visit(item.children, [...above, item]);
    }
  };
  visit(board.plan, []);
  return found;
}
export function gateLine(gate: GateFinding): string {
  const head = `${gate.item.id} ${quote(gate.item.text)}`;
  switch (gate.kind) {
    case "go_waiting": return gate.todo ? `${head} needs the owner's go and waits for the answer on ${gate.todo.id}` :
      `${head} needs the owner's go and For you has no question for it: add one todo with step "${gate.item.id}" and choices, the go first`;
    case "go_missing": return `${head} is at work without the owner's go: stop its job and ask the owner in For you with step "${gate.item.id}"`;
    case "requirements_missing": return `${head} has Build step ${gate.step.id} doing and ${gate.reason}: have the plan or design job ` +
      "quote each line of the owner's request and check it against the design";
    case "merges_without_go": {
      const prs = mergedPrs(gate.item.text).map(pr => `PR #${pr}`).join(" and ") || (releaseStep(gate.item.text) ? "the prod release" : "the merge or push");
      return `${head} is done, and the board shows no owner go that names ${prs}: a repo rule breach. Tell the owner in this run, and add one ` +
        `For you todo with step "${gate.item.id}" naming ${prs}, choices like "Yes, keep it" and "No, revert it"`;
    }
  }
}

/**
 * The open goals nobody works on (correction c11, Crawler VP 10-09: split work into subagents and jobs actively): a goal none of whose open steps
 * is live (no job at work on it, no thread moving it, the chat not on it) and at least one of whose open steps is an orphan (no live owner, no
 * For you todo, no wait) that does not look done (that one needs a check and a close, not a job). A goal with a live job, or with only waiting
 * and For you steps, is not idle. Board order, with its orphan steps.
 */
export function idleGoals(steps: readonly StepView[], done: ReadonlySet<string> = new Set()): { goal: { id: string; text: string }; steps: StepView[] }[] {
  const goals = new Map<string, { goal: { id: string; text: string }; views: StepView[] }>();
  for (const view of steps) {
    const goal = view.goal ?? { id: view.item.id, text: view.item.text };
    const entry = goals.get(goal.id) ?? { goal, views: [] };
    entry.views.push(view);
    goals.set(goal.id, entry);
  }
  const unowned = (view: StepView) => view.cls === "orphan" && !done.has(view.item.id);
  return [...goals.values()].filter(({ views }) => !views.some(view => view.cls === "live") && views.some(unowned))
    .map(({ goal, views }) => ({ goal, steps: views.filter(unowned) }));
}
/** The finding for an idle goal: its open steps with no owner, and the ask to start jobs. */
export const idleGoalLine = ({ goal, steps }: ReturnType<typeof idleGoals>[number]): string =>
  `${goal.id} ${quote(goal.text)} has no live job and ${plural(steps.length, "open step")} nobody owns (${steps.map(view => view.item.id).join(" ")}): ` +
  "start jobs for its independent work now, in parallel";
