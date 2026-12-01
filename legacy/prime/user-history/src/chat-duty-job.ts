import { replaceableLine } from "./agent-outbox.ts";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { clockTime, localTime } from "./checkin-settings.ts";
import type { JobRegistry } from "./chat-sources.ts";
import type { ArchiveBy } from "./service-archives.ts";
import type { PrimeUpdate } from "./prime-update.ts";
import { BRIEF_ITEMS } from "./shared/brief-cap.ts";
import { MERGE_RULE } from "./shared/chat-board.ts";
import { releaseGo } from "./shared/release-go.ts";
import { type DutyCard, type DutyCut, type DutyJobRef, headlineMetric, type MetricResult, type RedOwners, verdictMetrics } from "./shared/chat-duties.ts";
import { poolSlot } from "./shared/chat-feed.ts";
import { CUT_TAIL_BYTES, tailLines } from "./cut-end.ts";
import { lastTurnError } from "./held-turns.ts";
import { dutyLink } from "./shared/duty-fixes.ts";
import { isParkedHold, OWNER_PROMPT_HOLD } from "./shared/todo-hold.ts";
import { stallWords } from "./shared/stalled-calls.ts";
import type { MetricStreak } from "./shared/duty-streak.ts";
import type { JobModel } from "./job-resume.ts";
import type { ServiceBrief } from "./brief-keeper.ts";
import type { AgentQueueReading, SessionRow, ThinkingLevel, ThreadSchedule } from "./shared/types.ts";
import { fileLines } from "./file-lines.ts";
import { reportedSince, reportReader } from "./duty-job-report.ts";
import { modelReplyAt } from "./send-once.ts";
import { HANDED_OVER_REASON } from "./daemon-worker-start.ts";

/**
 * Duty jobs: on every scheduled run of a duty (the built-in check-in included) the server starts one job for it, a root session linked to the
 * chat the way a root the chat starts with rlm.create_session is (the job registry, by session id), so it shows in the chat's Agents card, gets
 * the job reply guideline, and reports to the chat. Its brief is the duty, the owner's words and the precheck; the job decides what to check,
 * what to fix and what to start. The server only measures and starts it.
 */

/**
 * The folder that holds scripts/board-apply.ts, the command a duty job applies its board ops with. A release folder is named through the live
 * `current` link, because a later release prunes it: on 10-20 a job ran add.ts from its brief's release-b8c6bba path, so d2's precheck cwd
 * pointed at a pruned folder and two runs failed with spawn ENOENT, and release-0575099 was gone 5 minutes after it went live.
 */
const USER_HISTORY = liveFolder(join(import.meta.dirname, ".."));

/** A folder in a release of the :5182 chat (`sieun-pi-chat`) or of apps/chat (`sieun-pi-apps-chat`), named through that app's `current`. */
export function liveFolder(dir: string): string {
  const match = /^(.*\/sieun-pi(?:-apps)?-chat)\/release-[^/]+(\/.*)?$/.exec(dir);
  if (!match) return dir;
  const live = `${match[1]}/current${match[2] ?? ""}`;
  return existsSync(live) ? live : dir;
}

/** The chat a duty job works for: its session id and name (the job's reply target), its working folder, and its board file. */
export interface DutyChat { id: string; name: string; cwd: string; board: string }
/** What the duty runner needs to start and retire duty jobs; the backend wires it to the thread hub, the catalog and the job registry. */
export interface DutyJobHost {
  /**
   * The chat as a duty job needs it. A chat with no catalog row gets one full list of the daemon's sessions and a second look: null when that
   * list does not show it either, and a rejection when the list fails. After a restart the catalog has no rows until a full list answers
   * (10-12 16:07 to 16:27Z the list timed out at 30 s and 14 duty runs of 7 chats lost their job as "the catalog does not list the chat").
   */
  chat(chatId: string): Promise<DutyChat | null>;
  /** Whether a duty job still works: its own turn, a subagent below it, or anything else its tree waits on (`treeWait`). False when it is gone or archived. */
  working(job: DutyJobRef): Promise<boolean>;
  /**
   * Starts the job: a new root session named `name` in the chat's folder, registered as the chat's job, with `brief` as its first message.
   * `since` is when the run started: a session of the job's name made since then is this run's own, from a create that timed out before a restart.
   * `model` is the model and thinking level the session starts on; absent, the daemon's default.
   */
  start(chat: DutyChat, name: string, brief: string, since?: number, model?: JobModel): Promise<DutyJobRef>;
  /**
   * Drops a finished duty job from the registry, so the chat's Agents card lists only the current one, and queues its archive
   * (src/chat-archive-queue.ts): a slow daemon never holds up the next start.
   */
  retire(job: DutyJobRef): Promise<void>;
  /**
   * The duty jobs to archive now, with one catalog read: each `last` job (its duty's newest) whose turn has ended, listed, not archived, not
   * working, past its brief (2 or more messages) and not settled on a failed model call (the chat's revive restarts those), and each `older` job
   * that is still listed, not archived and not working; neither kind waits on a scheduled job or on its tree (`treeWait`). A host without it
   * (test fakes) stops no job early.
   */
  ended?(last: readonly DutyJobRef[], older?: readonly DutyJobRef[]): Promise<DutyJobRef[]>;
  /** Queues the archive of an ended duty job, so its worker and Python kernel stop; it stays registered until the next run retires it. */
  stop?(job: DutyJobRef): Promise<void>;
  /**
   * How the job was cut (`readJobCut`) when it does not work and its transcript ends on a failed model call; null otherwise. A host without
   * it (test fakes) reads no job as cut.
   */
  cut?(job: DutyJobRef): Promise<DutyCut | null>;
  /**
   * Continues a job the runner kept for its pi-pool slot (`DutyCut.slotAt`) with `words`, once pi-pool admits its tree: true when the job
   * is listed and not archived (one that works again, continued by the job sweep's pass, gets no second message), false when it is gone or
   * archived. A host without it (test fakes) keeps no cut job, and every cut run reruns with a new job.
   */
  resume?(job: DutyJobRef, words: string): Promise<boolean>;
  /**
   * Why a later run must keep the job up for now, or null: the job waits in pi-pool for its slot (the chat's revive continues it then), its
   * tree waits in pi-pool's turn queue (`turnQueueWait`), or the daemon holds a scheduled job for it, such as the quota-resume of a session
   * parked on a provider limit. A job whose report is in (`reported`) is kept only by its scheduled job or a board.wake it owes. A gone or
   * archived job is never kept, and a failed schedule read rejects. A host without it (test fakes) keeps no job.
   */
  kept?(job: DutyJobRef, reported?: boolean): Promise<string | null>;
  /**
   * Whether the job sent the chat `chatId` a message after its last prompt (`reportedSince`): its report is in, so its work is done even
   * while late notices wake it. Such a job is kept only by a scheduled job or a board.wake (`kept` with `reported`). On 10-23 the Wiki dream's
   * 17:21 job sent its report at 23:15Z, then 18 late "child-exited" notices and harness digests woke it one turn at a time, each turn waiting
   * 15 to 30 min in pi-pool's turn queue, so it read working or kept until 05:39Z, and the d4 runs of 00:26Z and 05:18Z (5 and 12 wiki
   * problems) started no job and handed nobody their pages. A host without it (test fakes) reads no job as reported.
   */
  reported?(job: DutyJobRef, chatId: string): Promise<boolean>;
  /** Sends a working job a message into its current turn (a steer); a host without it (test fakes) hands nothing to a working job. */
  steer?(job: DutyJobRef, text: string): Promise<void>;
  /**
   * Whether the job's root or a subagent below it wrote a model reply at or after `since` (`modelReplyAt`), so a later run can tell a job at
   * work from one parked on pi-pool or answering with empty failed turns. A host without it (test fakes) reads every job as replying.
   */
  repliedSince?(job: DutyJobRef, since: number): Promise<boolean>;
  /**
   * Whether the newest turn of the job's root or of a subagent below it ended on a pi-pool slot wait (`jobCut` with `slotAt`) written at or
   * after `since`, for a slot at or after `slotFrom`: pi-pool parked the tree, which then has no account to reply with. A host without it
   * (test fakes) reads no job as parked.
   */
  poolParked?(job: DutyJobRef, since: number, slotFrom: number): Promise<boolean>;
}

/**
 * The cut a duty job's transcript lines end on: the last turn failed on the model call (`lastTurnError`), a pi-pool wait or a provider error,
 * with its time, its provider and pi-pool's slot when the error names one (`poolSlot`). Null when the last turn ended any other way. The run
 * record's own `failure` flag cannot say it: on 10-19 the daemon reloaded check-in 01a1521d after the idle unload stopped it at 03:06:30Z,
 * its row lost the failure, and the runner read the job as finished.
 */
export function jobCut(lines: readonly string[]): DutyCut | null {
  const error = lastTurnError(lines.join("\n"));
  if (error === undefined) return null;
  for (let index = lines.length - 1; index >= 0; index--) {
    let entry: { type?: unknown; timestamp?: unknown; message?: { role?: unknown; provider?: unknown } };
    try { entry = JSON.parse(lines[index]!); } catch { continue; }
    if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
    const slotAt = poolSlot(error);
    return { error, at: Date.parse(String(entry.timestamp)), ...typeof entry.message.provider === "string" ? { provider: entry.message.provider } : {},
      ...slotAt === null ? {} : { slotAt } };
  }
  return null;
}

/** `jobCut` of a session file's tail (`CUT_TAIL_BYTES`); null when the file is gone. */
export const readJobCut = async (file: string): Promise<DutyCut | null> => jobCut(await tailLines(file, CUT_TAIL_BYTES));

/**
 * A duty job's name: the duty's name in lowercase, the chat's name and the start time, like `check-in frontend bro 14:00`. Root sessions share
 * one parent, so a name without the chat collided at the first live tick: 4 of 9 chats got "check-in 01:40 is unavailable" (10-09).
 */
export const dutyJobName = (duty: string, chat: string, at: number): string => {
  const short = chat.replace(/[*_`#]/g, "").replace(/\s+/g, " ").trim().slice(0, 32).trim();
  return `${duty.trim().toLowerCase()}${short ? " " + short : ""} ${clockTime(at)}`;
};

/** What a duty job's brief holds: the duty, the chat, the job's name and start, the measure against the targets, and the precheck's findings (markdown). */
export interface DutyJobInput {
  duty: Pick<DutyCard, "name" | "ownerWords" | "goal" | "metrics"> & { id?: string; onMiss?: string; boardGoal?: string };
  chat: Pick<DutyChat, "id" | "name" | "board">;
  job: string; at: number; measure: string; findings: string;
  /** What this duty's job looks at besides the generic rules, in the owner's terms. */
  focus?: readonly string[];
  /** The miss streak of each metric this run missed (`metricStreaks`), with the fix step the run found for it. */
  misses?: readonly MetricStreak[];
  /** The run's parts of counted metrics (`metricParts`); each one off target is work this job does now (`partLines`). */
  parts?: Readonly<Record<string, MetricResult>>;
  /** How this duty's job reports to the chat, in place of the generic report rule; the check-in's is `CHECK_IN_REPORT`. */
  report?: string;
  /** The check-in's own prompt body (`checkInPrompt` and its detail file): set, the brief is `checkInJobBrief` with no stock rules (c90). */
  prompt?: string;
  /** `<dutyId>.chat-handed.json`, the items a run handed the chat while this job took no message, which the job skips (`takenLine`). */
  taken?: string;
}

/** The owner's sentence for the check-in (c90, 2026-10-15 23:52Z), which the check-in prompt opens with. */
export const CHECK_IN_WORDS = "check conversation and sync Plans to actual status, and resume tasks, nudge agents to achieve the goal. be aggressive, poteto mode use subagents aggressively";

/**
 * The check-in job's brief (c80, c90; owner 10-16: "it should be based on metrics, more sophisticated"): the owner's sentence, where the chat's
 * board and conversation are, the goals' numbers and the actions due (`prompt`), and the four calls the job acts with. No stock rule lines and
 * no list of step ids: the detail file the prompt names holds every finding.
 */
export function checkInJobBrief({ chat, job, at, prompt, report }: Pick<DutyJobInput, "chat" | "job" | "at" | "report"> & { prompt: string }): string {
  const agentDir = dirname(dirname(dirname(chat.board)));
  return [
    `# ${job}: the check-in of the chat "${chat.name}"`,
    `You are the check-in job "${job}" of the chat "${chat.name}", started ${localTime(at)}. The owner's words for the check-in (verbatim):\n\n> ${CHECK_IN_WORDS}`,
    "The plan holds only tasks that finish, and this run pushes each open step toward done: resume its job, start a fix job, or close it with the " +
      "evidence you checked. Upkeep is a duty metric, so a goal or step whose title says keep, stays, always or every ... is green leaves the plan. " +
      "Goals are a few measured outcomes in the owner's terms, like \"Instagram profiles crawl at 10k a minute, held 6 h\", with their steps under " +
      "them. A problem that kept coming back in the thread becomes a duty metric, and a goal or step whose target reads met closes at once when a duty keeps its metric.",
    `The chat's session id is ${chat.id}. Its board is ${chat.board}, and its conversation is ${join(agentDir, "sessions", `${chat.id}.jsonl`)}.`,
    prompt,
    "## How to act",
    [
      `Apply board changes with \`import json, shlex\` and \`${boardApplyCall(chat)}\`, where ops are chat_board ops.`,
      "Start a job with `await rlm.create_session(brief, name=..., cwd=...)` and set it as its step's job in the same board change. Message a " +
        `job of the chat with \`${jobSteerCall(chat)}\`: the server delivers it, and restarts a job whose last turn failed. Write that message ` +
        "in a few plain sentences that name at most 2 step ids in a paragraph, and the other steps by a few words of their title: on 10-18 the " +
        "12:40 steer to a gaps job listed four step ids in one paragraph, which the job had to look up on the board.",
      `${report ?? "Send the chat one short report when your work is done."} Send it with \`${checkInReportCall(chat)}\`. Its first line tells the ` +
        "chat service that your report replaces an older check-in report still waiting for the chat, so a chat that was away reads only the newest.",
    ].map(line => `- ${line}`).join("\n"),
  ].join("\n\n") + "\n";
}

const runs = (count: number): string => `${count} ${count === 1 ? "run" : "runs"}`;
/** The owned classes of an aggregate metric's reds in words, like "5 with a live fix job, 8 waiting on the owner". */
const ownersWords = (owners: RedOwners): string => ([
  [owners.live, "with a live fix job"], [owners.owner, "waiting on the owner's For you todo"], [owners.aging, "aging out of a trailing window"],
  [owners.swFactory, "in :5184 chats sw factory runs"], [owners.ownRuns, "pushed by their own duty's runs"],
] as const).filter(([count]) => count > 0).map(([count, words]) => `${count} ${words}`).join(", ");
const owner = (fix: NonNullable<MetricStreak["fix"]>): string => fix.job ? `job ${fix.job}` : "no job";

/**
 * One line per missed metric: its streak and what this run must do about it. A metric with a live fix job gets a steer, one with none gets a
 * new fix job, and a stuck one (CHANGE_APPROACH_MISSES misses with no move) gets a new root-cause job that names the fix that did not work. A
 * windowed count with no new event since the last run (`quietSince`) gets no job, and nor does one whose fix step an open For you todo, the
 * owner's own sign-in prompt or a correction that parks it holds (`FixLink.hold`) with no live job, stuck or not: on 10-23 d5's runs pushed for a new job on p919, which waited only on Railway Breach's t11.
 * Nor does an aggregate metric whose every counted red has an owner (`MetricStreak.redOwners`), such as d9's duties_green_pct.
 */
export function missLine(dutyId: string, streak: MetricStreak, label: string, unit = "", now: number = Date.now()): string {
  const link = JSON.stringify(dutyLink(dutyId, streak.key));
  const where = `${streak.key} (${label}) is ${streak.value}${unit}, target ${streak.op} ${streak.target}${unit}, missed ${runs(streak.misses)} in a row` +
    `${streak.misses > 1 ? streak.moved ? ", moving toward the target" : ", not moving toward the target" : ""}.`;
  const fix = streak.fix;
  if (streak.redOwners && streak.redOwners.none === 0) {
    return `${where} Every red it counts has an owner that this duty's other metrics judge: ${ownersWords(streak.redOwners)}. Start no job and add ` +
      `no plan step for it${fix ? `, and give ${fix.step} no successor when it closes` : ""}; push the chats on the push list, which moves these reds.`;
  }
  if (fix?.stalled && !fix.live) {
    const pid = fix.stalled.process?.pid;
    return `${where} Its fix step ${fix.step} has the job ${fix.job ?? fix.stalled.session}, which is stalled, not live: it ${stallWords(fix.stalled, now)}. ` +
      `${pid !== undefined ? `Stop that process with \`kill ${pid}\` (\`kill -9 ${pid}\` if it is still there 10 s later)` : "Stop the process its open call runs"}, then steer ` +
      `${fix.job ?? `session ${fix.stalled.session}`} with agent_message.send: name the call you stopped and why, this number, and ask it to search a narrow path ` +
      `(rg with a named folder, never a walk of all of home) and land the code fix. Start a new fix job only when it has not written again by your next run.`;
  }
  if (streak.quietSince !== undefined) {
    return `${where} Its newest counted event is from ${localTime(streak.quietSince)}, before the last run, so no new event came since and the number ` +
      `moves toward its target as older events leave its window. Start no new job for it${fix ? ` and leave ${fix.step} as it is` : ""}; check the source for a new event.`;
  }
  if (fix?.hold !== undefined && !fix.live) {
    const [on, until] = fix.hold === OWNER_PROMPT_HOLD ? [OWNER_PROMPT_HOLD, "he has passed it, with no For you todo for it"]
      : isParkedHold(fix.hold) ? [fix.hold, "he lifts that correction, with no For you todo for it"]
      : [`the owner's open For you todo ${fix.hold}`, "that todo is done"];
    return `${where} Its fix step ${fix.step} waits on ${on}, and only he moves this number. Start no job ` +
      `and steer none for it, and leave ${fix.step} as it is until ${until}.`;
  }
  if (streak.stuck) {
    return `${where} Change approach: ${fix ? `the fix ${fix.step} (${owner(fix)}) did not move it` : "no fix step moved it"}. Start a new ` +
      "root-cause job with rlm.create_session that finds why the last fix did not move the number and fixes that cause in code. Do not run the " +
      `same fix again. Once it returns the job's session id, add its own plan step with duty ${link}, the new job and its sessionId${fix ? `, and close or drop ${fix.step} with a note naming the new step` : ""}.`;
  }
  if (fix?.live) return `${where} Its fix step ${fix.step} has the live job ${fix.job}: steer that job with this number and what the precheck found, and push it to land the code fix. ` +
    `${fix.job} stays the owner when your own lookup of it fails, times out or does not find it, since the server found it at work.`;
  return `${where} ${fix ? `Its fix step ${fix.step} has ${fix.job ? `no live job (${fix.job} is not at work)` : "no job"}.` : "No plan step fixes it."} Start a fix job with ` +
    "rlm.create_session whose brief is to find the cause and land a code change that moves this number. Once it returns the job's session id, " +
    `${fix ? `set that job and its sessionId on ${fix.step} if it is still open, else add a plan step` : "add a plan step"} with duty ${link}, that job and its sessionId.`;
}

/** An aggregate metric's miss whose every counted red has an owner (`MetricStreak.redOwners`), which `missLine` starts no job for. */
const ownedReds = (streak: MetricStreak): boolean => streak.redOwners?.none === 0;
/** The missed metrics' section header: a fix step for each, less the misses whose every red has an owner (`ownedReds`). */
function missedHeader(shown: readonly MetricStreak[]): string {
  const owned = shown.filter(ownedReds).length;
  if (!owned) return "## Missed metrics: each one needs a fix step with a live job";
  if (owned === shown.length) return "## Missed metrics: every red they count has an owner, so they need no fix step of this chat";
  return "## Missed metrics: each one needs a fix step with a live job, except where its line says every red it counts has an owner";
}

/** The rules every job the server starts for a chat follows, in brief order. */
function chatJobRules(): string[] {
  return [
    "Two hard gates hold for every chat. A step marked as needing the owner's go moves only after the owner answers its For you todo with a go " +
      "(a step whose only target is staging never needs one): " +
      "never start, steer or report work on it as approved before that, and stop a job that started without it. A Build step starts only after " +
      "its goal's requirements check: a plan or design job's report quotes the original owner request and checks each line of it against the " +
      "design before build.",
    releaseGo.preapproval ? MERGE_RULE : `${MERGE_RULE} A merge step done without that go is a repo rule breach: report it to the owner in your report, with the PR.`,
    "A goal can carry a target: when you measure it, apply plan_update with its whole target, like " +
      "`{\"op\":\"plan_update\",\"id\":\"p1\",\"target\":{\"metric\":\"proxy bandwidth used\",\"target\":200,\"unit\":\"Mbps\",\"current\":8,\"measuredAt\":\"2026-10-09T21:00:00+09:00\",\"source\":\"proxy dashboard, 24 h average\",\"direction\":\"up\"}}`. Give direction \"down\" when lower is better, such as a wait. " +
      "Close the largest gap first: start or steer the job that moves the number.",
    "Never push a ci/ branch or use --push-ci: build the commit object for auto-sns-agent " +
      "(`node scripts/repo/agent/commit.mjs --object-only -m \"<type>(<scope>): <what>\" <files>`). A commit that changes only skill or doc text " +
      "(`.agents/skills/**`, `*.md` references) needs no probe slot: land it yourself with `node scripts/repo/agent/land-object.mjs <sha>` from " +
      "~/Documents/Github/auto-sns-agent, which runs no CI gate, and the next push run checks it. Send a code commit to the chat, which asks Fable for a probe slot; " +
      "code reaches the shared tip only after its own green probe. Every file you touch stays " +
      "under its light-guard line limit (1,000 lines for most source files); split a file before it would cross it.",
    "Never cancel or rerun an auto-sns-agent CI run (`gh run cancel`, `gh run rerun` or their API calls), yours included; a superseded run is cancelled by " +
      "Fable's loop or its own probe family, so send Fable its id through the chat, and push a fresh run for a new attempt.",
    "Do what you can reach yourself: Convex data is read with auto-sns-agent's `scripts/repo/convex/call.mjs` and written through its `convex-run` workflow; " +
      "never ask the owner for his browser or to act as him, and turn such a For you todo into a job.",
    "Never send anything outside on your own: an email, a vendor or support ticket reply, a customer message or a public post is drafted and " +
      "put in For you with the draft and choices; it goes out only after the owner approves it there. A vendor's support is never asked for help " +
      "at all, not even with his ok: solve it through the portal, the API, the console and SSH (c79).",
    "Act directly and ship: do not invent waiting rules, extra review rounds or safety gates of your own; keep only the gates the owner asked for.",
    "No cap, throttle, timeout, rate or caution line without a measurement, a vendor limit or an incident cited next to the number; remove unbacked ones.",
  ];
}

/** The board-apply call a job the server starts runs for its board ops, as Python. */
const boardApplyCall = (chat: Pick<DutyChat, "id" | "board">): string =>
  `await bash("cd ${USER_HISTORY} && node --import tsx scripts/board-apply.ts ${chat.id} " + shlex.quote(json.dumps(ops)) + " --data-dir ${dirname(dirname(chat.board))}")`;
/** The call a job the server starts uses to message a job of its chat, as Python: the server delivers it (`Chats.steerJob`). */
const jobSteerCall = (chat: Pick<DutyChat, "id">): string =>
  `await bash("cd ${USER_HISTORY} && node --import tsx scripts/job-steer.ts ${chat.id} " + shlex.quote(job_name) + " " + shlex.quote(text))`;
/** A check-in job's report call: the report opens with a replaceable key (src/agent-outbox.ts), since each check-in restates the chat's whole state. */
/** The check-in job's report call, printing its receipt like `reportCall`. */
const checkInReportCall = (chat: Pick<DutyChat, "name">): string =>
  `print(await agent_message.send(${JSON.stringify(replaceableLine(CHECK_IN_REPORT_KEY) + "\n\n")} + report, receiver_role="sibling", receiver_name=${JSON.stringify(chat.name)}))`;
/** The replaceable key of a check-in job's report. */
export const CHECK_IN_REPORT_KEY = "check-in report";
/** The report call a job the server starts ends with. It prints the send's receipt, which tells the runner the report is in (`DutyJobHost.reported`). */
const reportCall = (chat: Pick<DutyChat, "name">): string => `print(await agent_message.send(report, receiver_role="sibling", receiver_name=${JSON.stringify(chat.name)}))`;

/**
 * The brief lines for a run's parts that are off target: work the verdict counts soon, which a push run starts a job for (`pushMisses`). The
 * Wiki dream push job of 09:27Z on 10-25 read wiki_problems 0 with wiki_problems_following 6, took the met verdict as nothing to do, ended
 * in one turn with "the next run will see them counted", and its after-job measure read 2 two minutes later and 5 by 10:25Z.
 */
export function partLines(duty: Pick<DutyCard, "metrics">, parts: Readonly<Record<string, MetricResult>>): string[] {
  const counted = verdictMetrics(duty.metrics);
  return Object.entries(parts).flatMap(([key, part]) => {
    const metric = counted.find(entry => key.startsWith(`${entry.key}_`));
    return part.met || !metric ? [] : [`${key} is ${part.value}${metric.unit ?? ""}, target ${part.op} ${part.target}${metric.unit ?? ""}: these items count in ${metric.key} soon.`];
  });
}

/**
 * The brief line that keeps each flagged item with one owner: a run that finds the job parked hands the chat the items no session works, and
 * the job, which may get its slot later, skips them. On 11-10 the 09:14 dream job worked again from 01:19Z and started writers at 01:25Z for
 * the pages the chat's "wiki stale pages 0929" subagent had taken at 00:30Z. The job matches the whole key: on 11-17 the 16:37 dream job
 * matched kind and item alone and skipped apps/search/campaigns/settle.html, which fell behind again at 11:19Z after the chat's writer had
 * checked it at 11:13Z, so the key of its 06:21Z check kept the new staleness from everyone.
 */
const takenLine = (file: string): string =>
  `Right before you start work on a flagged item, whether from this brief, a later message or a precheck you rerun, read ${file} if it exists. ` +
  "It lists the items the server handed the chat while you took no message, such as while pi-pool parked you, as `kind|item|sig` keys. The " +
  "chat's own subagents own those items, so skip each flagged item whose `kind|item|sig` key equals a key there, and name the skipped items " +
  "in your report. A wiki page's sig is its check time, so a key with an older sig is a staleness the chat already fixed, and the page's new " +
  "staleness is yours.";

/**
 * The duty job's brief (owner 10-09: "every (n min/h/day) -> code precheck -> run job with that context to 'fix issues, check what duty
 * specifies, be a VP, report to user what needed'"; "control flow should be dynamically defined by agent"): the duty in the owner's words, the
 * precheck as information, and how a chat job works. It names no fixed list of checks and no verdict; a quiet run ends in one short turn.
 */
export function dutyJobBrief({ duty, chat, job, at, measure, findings, focus = [], misses = [], parts = {}, report, prompt, taken }: DutyJobInput): string {
  if (prompt !== undefined) return checkInJobBrief({ chat, job, at, prompt, ...(report ? { report } : {}) });
  const send = reportCall(chat);
  const headline = headlineMetric(duty.metrics);
  const counted = verdictMetrics(duty.metrics);
  const shown = misses.filter(streak => counted.some(metric => metric.key === streak.key));
  const apply = boardApplyCall(chat);
  const due = partLines(duty, parts);
  return [
    `# ${job}: the ${duty.name} duty of the chat "${chat.name}"`,
    `You are the duty job "${job}" of the chat "${chat.name}" (session id ${chat.id}), started ${localTime(at)}. The server starts one duty job ` +
      `on each scheduled run of this duty, with the precheck below as context. Act as the chat's VP for this duty.`,
    "## The duty",
    `Goal: ${duty.goal}`,
    `Owner's words (verbatim):\n\n${duty.ownerWords.split("\n").map(line => `> ${line}`).join("\n")}`,
    ...(duty.onMiss ? [`What to do about a miss: ${duty.onMiss}${duty.boardGoal ? ` Fixes go under the plan item ${duty.boardGoal}.` : ""}`] : []),
    ...(headline ? [`## Headline KPI\nThis run is judged on moving one number: ${headline.label} (${headline.key} ${headline.op} ${headline.target}${headline.unit ?? ""}). ` +
      "Spend the run on the work that moves it most; the other targets and the number of checks you run are detail."] : []),
    `Targets: ${counted.map(metric => `${metric.key} ${metric.op} ${metric.target}${metric.unit ?? ""} (${metric.label})`).join("; ")}.`,
    "## What the precheck found",
    `Measured against the targets: ${measure}. This is information, not a verdict: a met target does not mean nothing needs work, and code ` +
      "cannot see everything. Check the real state.",
    findings,
    ...(shown.length ? [`${missedHeader(shown)}\n` +
      shown.map(streak => { const metric = counted.find(entry => entry.key === streak.key); return `- ${missLine(duty.id ?? "<dutyId>", streak, metric?.label ?? streak.key, metric?.unit, at)}`; }).join("\n") +
      (shown.every(ownedReds) ? "\n\nSuch a miss still reads as not ok: this run moves it through the push list, since each red it counts belongs to another chat's fix or wait."
        : "\n\nA miss is never accepted as it stands. A fix step is a plan step with `duty` set to `<dutyId>/<metricKey>` and `job` set to a job that " +
          "works on a code change, not a note or a later wait. When a fix step closes, the server runs this duty again at once to check the number moved.")] : []),
    ...(due.length ? [`## Work due before it counts\n${due.map(line => `- ${line}`).join("\n")}\n\nThis run started for these items. Fix each one ` +
      "now as you would a miss, even though the target reads met, because the next push may come only after they count."] : []),
    "## How to work",
    [
      `The chat's board is the JSON file ${chat.board}: the plan with its step notes and the For you todos with the owner's answers. Read it, then ` +
        "check the real state behind it: the jobs (`await agent_observe.list_agents()`, `await agent_observe.recent_messages(name)`), the commits, " +
        "the live pages, and other threads' last messages.",
      "Fix the issues you find and check what the duty specifies. You decide what to check and what to start from what you find: control flow " +
        "is decided by agents, not by loops in code.",
      "Work like the engineer who owns this system. Script what can be scripted, read the monitoring the owner would read (his dashboard, the live " +
        "page, the real logs), and decide from what you see. When a duty rule or metric does not make sense, change or drop it: edit its duty JSON or " +
        `check script under ${join(USER_HISTORY, "scripts/duties")}, apply it with \`node --import tsx scripts/duties/add.ts ${chat.id} <duty.json>\`, ` +
        "or delete a whole duty with `scripts/duties/remove.ts`, and say why in your report. Skip nitpicks and spend the run only where it has real " +
        "impact on a system that breaks easily.",
      ...focus,
      ...taken ? [takenLine(taken)] : [],
      "Split work by the job rules: one goal per job, one subagent per unit of output, and work of 1 to 3 tool calls stays inline. Start " +
        "subagents with `await rlm.spawn(brief, name=...)`, all at once, each brief ending with `await agent_message.send(report, receiver_role=\"parent\")`; " +
        "end your turn, read each reply as it comes, and delete each subagent after its report. Work for another repository goes to " +
        "`await rlm.create_session(brief, name=..., cwd=...)`.",
      "Map the chat's work as a graph: one job or subagent per part, never steps piled on one old long-running session; when the findings list " +
        "a session that carries too much, move its steps to new jobs per part. Heartbeats the check-in covers go: name each for the chat to delete.",
      "You can message another thread yourself to chase it: `await agent_message.send(text, receiver_role=\"sibling\", receiver_name=<thread name>)`. " +
        `A job of the chat is its subagent, which that cannot reach: message it with \`${jobSteerCall(chat)}\`.`,
      `Apply each board change to the chat's board yourself in this run, with \`import json, shlex\` and \`${apply}\`, where ops is a list of ` +
        "chat_board ops like `[{\"op\":\"plan_update\",\"id\":\"p4\",\"status\":\"done\",\"note\":\"live on production at 4f1c2a, checked on the live page\"}]`. " +
        "It checks and flags them as chat_board does and prints each op's summary with its flags; fix a flagged op in the same run. Close a step only on evidence you name in its note. A step whose run, " +
        "probe, land or push has not finished green and landed stays open with its job, which is a live owner.",
      "Every stuck step needs a live owner, a For you todo, or a close in this run. Give a step an owner that outlives this run with " +
        "`await rlm.create_session(brief, name=..., cwd=...)`, which registers the session as a job of the chat, and set the step's job to that " +
        "name in the same board change. A subagent you spawn is archived when the next run retires you, so spawn only for work that ends inside this run. " +
        "A step that waits on a CI run, a land or another thread has a live owner only while a job sleeps on a `board.wake` for that run or land, " +
        "or chases that thread; a wait nobody watches stays stuck, so give it that owner, or check the run now and do the next step.",
      ...chatJobRules(),
      "When nothing needs work, end in one short turn and send nothing; the server keeps this run's record.",
      `${report ? `Otherwise ${report[0]!.toLowerCase()}${report.slice(1)}` : `Otherwise send the chat one short report when your work is done, with only what the chat must act on: the headline number, the board ops ` +
        `you applied, at most ${BRIEF_ITEMS} items in plain words (like "p412 waits on land 37 with no job moving it", never a ` +
        `kind label or a list of step ids) or "nothing to act on", and the detail file path the findings name. Never paste the full flagged list.`} ` +
        `Send it with \`${send}\`.`,
    ].map(line => `- ${line}`).join("\n"),
  ].filter(part => part !== "").join("\n\n") + "\n";
}

/** The parts of the thread hub a duty job host uses. */
export interface DutyJobThreads {
  create(input: { cwd: string; name: string; provider?: string; modelId?: string; thinkingLevel?: ThinkingLevel }): Promise<{ id: string }>;
  prompt(id: string, input: { message: string; images: []; mode: "steer" }): Promise<void>;
}

/**
 * The archive the duty archive queue runs for a duty job: a session the catalog lists as live is archived as the service's (`duty_job_end`),
 * never as the owner's; one archived or gone is done. While a Prime update prepares or restores (`updating`) the try fails and the queue tries
 * again later, since a job the prepare drained reads idle before its restore: the runner holds its own stops then (chat-duty-run.ts), and an
 * archive queued just before the update must wait the same way.
 */
export const archiveDutyJob = (threads: { archive(id: string, by: ArchiveBy): Promise<void> }, rows: () => Promise<readonly SessionRow[]>,
  updating?: () => Promise<PrimeUpdate | null>) => async (id: string): Promise<void> => {
  const update = await updating?.().catch(() => null) ?? null;
  if (update) throw new Error(`Prime update ${update.requestId} is ${update.phase}; the archive waits until it ends`);
  const found = (await rows()).find(candidate => candidate.id === id);
  if (found && !found.archived) await threads.archive(id, "duty_job_end");
};

/** Why a job the chat's revive holds for pi-pool stays up (`DutyJobHost.kept`). */
const POOL_HELD = "waits on pi-pool for its slot";
/** Whether a `kept` reason is the chat's revive holding the job for its pi-pool slot (`POOL_HELD`): its tree holds a place in the pool's line. */
export const heldForPool = (why: string | null | undefined): boolean => why === POOL_HELD;

/**
 * Why the tree rooted at `tree` waits in pi-pool's turn queue, or null: a run of the tree is queued and none of its runs holds a working slot.
 * From 10-21 17:00Z to 10-23 08:44Z the runner replaced 160 duty jobs as stuck, 31 of them while their turn sat in this queue and 123 while
 * pi-pool held them for an account (4457a61d keeps those), and 149 had not worked 5 s; each new job asked again at the back of the line.
 */
export function turnQueueWait(reading: Pick<AgentQueueReading, "working" | "queued">, tree: string): string | null {
  if (reading.working.some(entry => entry.tree === tree)) return null;
  const place = reading.queued.filter(entry => entry.tree === tree).sort((a, b) => a.position - b.position)[0];
  return place ? `waits ${place.position} of ${place.total}${TURN_QUEUE}` : null;
}
const TURN_QUEUE = " in pi-pool's turn queue";
/**
 * Whether a `kept` reason is a turn-queue wait (`turnQueueWait`): the job's turn is only waiting for a slot, so a steer reaches it at its
 * next step, unlike a job pi-pool holds for an account or a quota park waits on.
 */
export const inTurnQueue = (why: string): boolean => why.endsWith(TURN_QUEUE);

/** The waits before each look for a session whose create failed (a timeout, a lost client): about 2 min in all. */
export const DUTY_LOOKUP_WAITS_MS: readonly number[] = [0, 10_000, 20_000, 30_000, 60_000];
/**
 * The daemon's refusal of a root name that any session ever had, archived ones included. A duty job's name holds only the clock time, so a
 * job started at the same minute on a later day collides with an archived one (frontend bro 10-12 03:41Z: "check-in frontend bro 12:39" was
 * taken by the archived job of 10-10, and both creates failed, so the check-in skipped).
 */
const NAME_TAKEN = /name .* is unavailable: an agent of that name already exists/i;
/** A taken duty job name with the local date before its time: `check-in frontend bro 10-12 12:39`. */
export const datedName = (name: string, at: number): string => {
  const date = localTime(at).slice(5, 10);
  return /\d\d:\d\d$/.test(name) ? name.replace(/(\d\d:\d\d)$/, `${date} $1`) : `${name} ${date}`;
};
/** Creates per start that fail for a reason other than a taken name: the first and one retry when the session never appeared. */
const CREATE_TRIES = 2;

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** A chat's name and folder from its session file: the header's cwd and the first session_info name (a chat is named at create). */
export async function savedChat(file: string): Promise<{ name: string; cwd: string } | null> {
  const lines = fileLines(file);
  let cwd: string | undefined;
  try {
    for await (const line of lines) {
      if (cwd === undefined) {
        const header = JSON.parse(line) as { type?: unknown; cwd?: unknown };
        if (header.type !== "session" || typeof header.cwd !== "string") return null;
        cwd = header.cwd;
      } else if (line.startsWith('{"type":"session_info"')) {
        const name = (JSON.parse(line) as { name?: unknown }).name;
        if (typeof name === "string" && name.trim()) return { name: name.trim(), cwd };
      }
    }
    return null;
  } catch { return null; }
}

/**
 * The backend's duty job host: the chat's name and folder from the catalog rows, a job's state from its row (gone counts as done), a start, and
 * a retire that unregisters and queues the archive. Starts from every chat run one at a time (10-09: 9 chats' check-ins fired within 3 min and 6 creates
 * timed out). A start creates the root; a create that fails may still have made the session, so the start looks for an unregistered session
 * with the job's exact name in the chat's folder for about 2 min and adopts it, else creates once more. It then registers the session id under
 * the chat's name before the first message (the extension reads the registry at that message) and sends the brief. A session it cannot
 * register or brief has its archive queued, so no duty job session is left outside the registry. Every archive goes through `archives`.
 */
export function dutyJobHost(input: { threads: DutyJobThreads; archives: { add(job: DutyJobRef): Promise<void> }; rows: () => Promise<readonly SessionRow[]>;
  registry: JobRegistry; board: (chatId: string) => string;
  /** Runs after the job is registered and before its brief, so its first request already carries its pool class (`dutyJobPriority`). */
  started?: (id: string, chat: DutyChat, name: string) => Promise<void>;
  /**
   * The chat's name and folder from its own session file (`savedChat`), for when the catalog has no row and its refresh fails. On 10-17 at
   * 21:00:50Z the first check-in slot of the new chat "YouTube index gaps" started no job, because the daemon's list timed out at 30 s at load 70.
   */
  saved?: (chatId: string) => Promise<{ name: string; cwd: string } | null>;
  /** A session's transcript file (`sessionFileOf`), which `cut` reads; absent, no job reads as cut. */
  sessionFile?: (id: string) => Promise<string | null>;
  /**
   * Each session's active or paused scheduled job, read from the daemon now (`Catalog.schedulesNow`), so `ended` keeps a job that waits on
   * one; absent: no job waits. A quota-parked session's resume is such a job ("quota-resume"), and an archive cancels it: at 04:27:06Z and
   * 04:33:30Z on 10-20 the runner archived roots 01a15622 and 01a1571c 2 min and 9 s after each parked on a 429, and the relays they held for
   * their subagents repeat c129, c110-plan-vs-duty and c48-ui-reference never went out.
   */
  schedules?: () => Promise<ReadonlyMap<string, ThreadSchedule>>;
  /**
   * What still waits on the job's tree (`treeWait` in src/duty-tree-wait.ts), given the daemon's scheduled jobs by session, so `ended` keeps a
   * job whose subagents, their scheduled jobs and wakes, queued input or outbox relays still wait, and `working` counts it as at work; absent:
   * nothing waits. A failed read stops no job that scan.
   */
  treeWait?: (id: string, scheduled?: ReadonlyMap<string, ThreadSchedule>) => Promise<string | null>;
  /**
   * The sessions the chat's revive holds until pi-pool gives them a slot (`Chats.poolHeldSessions`), so neither `ended` nor `kept` lets a run
   * archive one; absent: none is held. From 06:41:07Z to 06:44:17Z on 10-22, while Prime update 2004241-1792651168001 restored, the next runs
   * of d5, d4 and d6 retired 3 cut jobs pi-pool held since 06:32:30Z to 06:37Z, and 2 check-ins replaced their quota-parked jobs as stuck.
   */
  held?: () => ReadonlySet<string>;
  /** Every box's turn queue (`hostsQueueRead`), so `kept` keeps a job whose tree waits in it (`turnQueueWait`); a failed read keeps nothing. */
  queue?: () => Promise<Pick<AgentQueueReading, "working" | "queued">>;
  /** Why a board.wake the service still owes keeps the job up (one the job or a session below it set), or null; absent: no wake keeps it. */
  waking?: (id: string) => Promise<string | null>;
  /**
   * The brief records of the jobs it starts (brief-keeper.ts `serviceBriefs`), so the brief keeper sends a brief again that the session never
   * got; absent: none is kept.
   */
  briefs?: { add(brief: ServiceBrief): Promise<boolean>; drop(id: string): Promise<void> };
  /** The transcript files of the job's root and every subagent below it (`treeFilesOf`), which `repliedSince` reads; absent, every job reads as replying. */
  treeFiles?: (id: string) => Promise<readonly string[]>;
  refresh?: () => Promise<void>; lookupWaitsMs?: readonly number[]; sleep?: (ms: number) => Promise<void>; log?: (line: string) => void; now?: () => number }): DutyJobHost {
  const row = async (id: string) => (await input.rows()).find(candidate => candidate.id === id);
  const waits = input.lookupWaitsMs ?? DUTY_LOOKUP_WAITS_MS;
  const sleep = input.sleep ?? (ms => new Promise<void>(resolve => { setTimeout(resolve, ms); }));
  let queue: Promise<unknown> = Promise.resolve();
  /** The last wait `ended` logged for each job it kept, so a wait that holds over many scans is logged once. */
  const held = new Map<string, string>();
  const marks = reportReader();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };
  /**
   * An unregistered live session with the job's name in the chat's folder, made since `since`. An older one is a past job with the same clock
   * time: 10-12 13:24Z the 22:24 Local dev servers start adopted the 10-10 22:24 job, its brief failed, and that session stayed loaded.
   */
  const find = async (chat: DutyChat, name: string, since: number, after: readonly number[]): Promise<string | undefined> => {
    for (const wait of after) {
      if (wait > 0) await sleep(wait);
      await input.refresh?.().catch(() => {});
      for (const candidate of await input.rows().catch(() => [])) {
        if (candidate.name !== name || candidate.cwd !== chat.cwd || candidate.archived || Date.parse(candidate.created ?? "") < since) continue;
        if (await input.registry.chatOf(candidate.id) === undefined) return candidate.id;
      }
    }
    return undefined;
  };
  const createOrAdopt = async (chat: DutyChat, first: string, runAt?: number, model?: JobModel): Promise<{ id: string; name: string }> => {
    let cause = "";
    // A session made since the run started is its own. On 10-17 slack green guy's 22:11:50Z check-in run made "check-in slack green guy 07:11"
    // with a create that timed out, and each of the 3 service restarts after it counted only sessions made since its own attempt, found the name
    // taken, made the dated name, and then found that taken too: the run never got its job.
    const since = runAt ?? (input.now ?? Date.now)();
    // A taken name moves to the run's dated name, then to a numbered one, until the daemon takes one; a refusal is no failed create. On 10-18
    // the 05:06 KST catch-up of the 10-17 07:29 slot of "portal stays up" was dated with the day it ran, "10-18 07:29", so the real 10-18 07:29
    // run found both its names taken and started no job; "ci system" lost its 07:39 run the same way.
    const dated = datedName(first, since);
    let taken = 0;
    for (let tries = 1; tries <= CREATE_TRIES;) {
      const name = taken === 0 ? first : taken === 1 ? dated : `${dated} (${taken})`;
      try { return { id: (await input.threads.create({ cwd: chat.cwd, name, ...model ? { provider: model.provider, modelId: model.modelId } : {},
        ...model?.thinkingLevel ? { thinkingLevel: model.thinkingLevel } : {} })).id, name }; }
      catch (error) {
        cause = reason(error);
        // The chat handed over before this create went out (`ThreadHub.quiesce`): no session was made, and the successor starts the job.
        if (cause === HANDED_OVER_REASON) throw error;
      }
      const refused = NAME_TAKEN.test(cause);
      const found = await find(chat, name, since, refused ? [0] : waits);
      if (found) { input.log?.(`duty job ${name}: the create failed (${cause}) but the session exists; adopting it`); return { id: found, name }; }
      if (refused) { input.log?.(`duty job ${name}: the name is taken by another session; trying the next name`); taken++; continue; }
      input.log?.(`duty job ${name}: create ${tries} of ${CREATE_TRIES} failed and no session appeared: ${cause}`);
      tries++;
    }
    throw new Error(`no session after ${CREATE_TRIES} creates: ${cause}`);
  };
  return {
    async chat(chatId) {
      let found = await row(chatId);
      if (!found && input.refresh) {
        const failed = await input.refresh().then(() => undefined, error => reason(error));
        if (failed !== undefined) {
          const saved = await input.saved?.(chatId).catch(() => null);
          if (!saved) throw new Error(`the catalog cannot list the chat: ${failed}`);
          input.log?.(`duty ${chatId.slice(0, 8)}: the catalog cannot list the chat (${failed}); its session file names it "${saved.name}" in ${saved.cwd}`);
          return { id: chatId, name: saved.name || chatId, cwd: saved.cwd, board: input.board(chatId) };
        }
        found = await row(chatId);
      }
      if (!found) return null;
      // The folder saved in the chat's header wins over the row's, which is the live worker's folder: after the 10-22 thread move, Crawler VP,
      // CI and RepoOps and vent held auto-sns-agent in their headers while their workers still ran in /home/sieun, and every duty run they
      // started from 10-23 to 10-24 opened in /home/sieun.
      const saved = await input.saved?.(chatId).catch(() => null);
      return { id: chatId, name: found.name.trim() || chatId, cwd: saved?.cwd ?? found.cwd, board: input.board(chatId) };
    },
    async working(job) {
      const found = await row(job.id);
      if (!found || found.archived) return false;
      if (found.working || !input.treeWait) return found.working;
      const scheduled = input.schedules ? await input.schedules().catch(() => null) : new Map<string, ThreadSchedule>();
      return scheduled === null || await input.treeWait(job.id, scheduled).catch(() => "unread") !== null;
    },
    start: (chat, planned, brief, since, model) => serial(async () => {
      const { id, name } = await createOrAdopt(chat, planned, since, model);
      const message = name === planned ? brief : brief.split(planned).join(name);
      try {
        await input.registry.add([id], chat.name, chat.id);
        await input.started?.(id, chat, name);
        await input.threads.prompt(id, { message, images: [], mode: "steer" });
      } catch (error) {
        await input.registry.remove([id]).catch(() => {});
        const archived = await input.archives.add({ id, name }).then(() => "queued its archive", archiveError => `its archive could not be queued: ${reason(archiveError)}`);
        throw new Error(`session ${id} could not be registered and briefed (${reason(error)}); ${archived}`);
      }
      const kept = await input.briefs?.add({ id, name, prompt: message, at: (input.now ?? Date.now)(), ...model ? { model } : {} }).catch(error => reason(error));
      if (typeof kept === "string" || kept === false) input.log?.(`duty job ${name}: its brief is not kept for the brief keeper (${kept === false ? "no session file" : kept})`);
      return { id, name };
    }),
    async retire(job) {
      await input.registry.remove([job.id]);
      await input.briefs?.drop(job.id).catch(() => {});
      await input.archives.add(job);
    },
    async ended(last, older = []) {
      if (!last.length && !older.length) return [];
      const byId = new Map((await input.rows()).map(candidate => [candidate.id, candidate]));
      const idle = (job: DutyJobRef) => { const found = byId.get(job.id); return found !== undefined && !found.archived && !found.working ? found : undefined; };
      let ended = [...last.filter(job => { const found = idle(job); return found !== undefined && found.messageCount >= 2 && found.failure === undefined; }),
        ...older.filter(job => idle(job) !== undefined)];
      let scheduled: ReadonlyMap<string, ThreadSchedule> = new Map();
      if (ended.length && input.schedules) {
        const read = await input.schedules().catch(error => { input.log?.(`duty jobs: no job stops this scan, the daemon's scheduled jobs did not read: ${reason(error)}`); return null; });
        if (read === null) return [];
        scheduled = read;
        ended = ended.filter(job => !read.has(job.id));
      }
      const pooled = input.held?.();
      if (pooled?.size) ended = ended.filter(job => {
        if (!pooled.has(job.id)) return true;
        if (held.get(job.id) !== POOL_HELD) input.log?.(`duty job ${job.name}: not stopped, it ${POOL_HELD}`);
        held.set(job.id, POOL_HELD);
        return false;
      });
      if (!input.treeWait) return ended;
      const free: DutyJobRef[] = [];
      for (const job of ended) {
        const wait = await input.treeWait(job.id, scheduled).catch(error => `its tree did not read: ${reason(error)}`);
        if (wait === null) { held.delete(job.id); free.push(job); continue; }
        if (held.get(job.id) !== wait) input.log?.(`duty job ${job.name}: not stopped, ${wait}`);
        held.set(job.id, wait);
      }
      return free;
    },
    async stop(job) {
      await input.briefs?.drop(job.id).catch(() => {});
      await input.archives.add(job);
    },
    async cut(job) {
      if ((await row(job.id))?.working) return null;
      const file = await input.sessionFile?.(job.id);
      return file ? readJobCut(file) : null;
    },
    async resume(job, words) {
      const found = await row(job.id);
      if (!found || found.archived) return false;
      if (!found.working) await input.threads.prompt(job.id, { message: words, images: [], mode: "steer" });
      return true;
    },
    async kept(job, reported = false) {
      const found = await row(job.id);
      if (!found || found.archived) return null;
      if (!reported) {
        if (input.held?.().has(job.id)) return POOL_HELD;
        const queued = input.queue ? await input.queue().then(reading => turnQueueWait(reading, job.id), () => null) : null;
        if (queued) return queued;
      }
      const schedule = input.schedules ? (await input.schedules()).get(job.id) : undefined;
      if (schedule) return `has ${schedule.status === "active" ? "an active" : "a paused"} scheduled job${schedule.label ? ` (${schedule.label})` : ""}`;
      return reported ? await input.waking?.(job.id) ?? null : null;
    },
    async reported(job, chatId) {
      const file = await input.sessionFile?.(job.id);
      return file ? reportedSince(await marks(file, chatId)) : false;
    },
    async steer(job, text) {
      await input.threads.prompt(job.id, { message: text, images: [], mode: "steer" });
    },
    async poolParked(job, since, slotFrom) {
      if (!input.treeFiles) return false;
      for (const file of await input.treeFiles(job.id)) {
        const cut = await readJobCut(file).catch(() => null);
        if (cut?.slotAt !== undefined && cut.at >= since && cut.slotAt >= slotFrom) return true;
      }
      return false;
    },
    async repliedSince(job, since) {
      if (!input.treeFiles) return true;
      for (const file of await input.treeFiles(job.id)) {
        const written = await stat(file).then(info => info.mtimeMs, () => 0);
        if (written >= since && await modelReplyAt(file, since) !== null) return true;
      }
      return false;
    },
  };
}
