/**
 * A comm thread's link to its agent's work thread (`apps/chat/docs/agent-model.md`, phase 4): the `comm.hand` task that hands the work
 * thread one task and sends the comm thread pi-host's work-done notice when it settles, and the `stop_work` tool.
 *
 * A comm thread hands work over with Prime's `agent_message.send(task, receiver_role="sibling", receiver_name=<work thread>)`. pi-host
 * (`DurableThreads`) turns that send into a background `comm.hand` task of the comm thread's root conversation, which admits the task to
 * the work thread, waits across threads for that input to settle, and then submits the notice to the comm thread, as pi-rlm's ChildManager
 * does for a child (`children.ts` `rlm.deliver`):
 *
 * 1. `[work-done: no-reply agent:<work name>]` with the first 2,000 characters of the work thread's last text, when the work thread sent the
 *    comm thread no agent message and got no edit through on a post in the comm thread's room since the task started. An edit of the comm
 *    thread's post is how the work thread hands back an answer (`agent-profile.ts` `workInstructions`), so it counts as its report.
 *    When the run that settled the task started a job, the result is still to come, so the task follows the work thread (phase `follow`)
 *    and sends the notice once every such job is over, with the last text of the newest run a followed job's report or message started, or
 *    the task's own run's text when no such run came. A job such a run starts is followed too. In the 14 days to 12-01, 261 notices came
 *    right after a run that started a job or set a wake, and the comm turns they started cost $16.20, while the job's result came later
 *    (~/work/p467-prompt-slop/rows/work-done-notice/REPORT.md). A run that only set a `board.wake` still notifies at its end: 7 such notices
 *    in those 14 days, and a wake set days out would hold the task open that long.
 * 2. `[work-done: cancelled agent:<work name>]` when the input was aborted, such as by `stop_work`, under the same condition.
 * 3. `[work-failed agent:<work name>]` with the error whenever the input failed, as Prime's `[child-failed ...]` goes out even after a reply.
 *
 * The task is durable, so a pi-host restart resumes it at its phase, and the request ids (the hand-over's own, and `n:<work>:a<answer entry>`
 * for the notice, or `n:<work>:<submission>` when the input settled with no answer) keep each input once, so hand-overs that settle on the
 * same answer of the work thread send one notice, and `comm.noticed` drops a notice whose text the newest notice already carried. `stop_work` aborts the work thread's root conversation; it is a deferred tool that only a comm
 * thread's agent loads (`agent-profile.ts` `roleFields`).
 */
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  defineDoc, defineExtension, defineTask, defineTool, ROOT_CONVERSATION_ID, type DocumentReader, type Extension, type SettledSubmissionRecord, type SubmissionId, type Task,
  type Tx,
} from "@earendil-works/pi-durable";
import { label, PREVIEW } from "../../../pi-rlm/src/pi/children.ts";
import { STOP_WORK_TOOL, threadAgent } from "./agent-profile.ts";
import { agentIdOf, textOfMessage } from "./children.ts";

/** An agent message one thread sends another, as pi-host admits it. */
export interface CommSubmit {
  text: string;
  requestId: string;
  whenBusy: "steer" | "followUp";
  entry: { kind: "agent.message"; data: { from: string; via: string } };
}

/** What the comm side needs of pi-host's other threads; `DurableThreads` passes one per thread file. */
export interface CommHost {
  /** The thread this extension serves. */
  thread: string;
  submit(thread: string, input: CommSubmit): Promise<{ submission: SubmissionId }>;
  wait(thread: string, submission: SubmissionId, context: Context): Promise<SettledSubmissionRecord>;
  /** A settled input's answer entry in `thread`, as its message. */
  answer(thread: string, entry: number): Promise<Message | undefined>;
  name(thread: string): string;
  /** How many edits the thread `work` got through on posts of `room` (`RoomEditsDoc`). */
  edited(work: string, room: string): Promise<number>;
  abort(thread: string): Promise<void>;
  /**
   * The jobs of `work`'s root whose conversations were made after record id `after`, with whether each still runs (not removed, its
   * `rlm.child` status `running`, and the delivery task that owns it not over). A record id is minted in order across a file, so a job
   * that a run started after an input's admission has a conversation id above that submission's id.
   */
  jobs(work: string, after: number): Promise<{ id: number; live: boolean }[]>;
  /**
   * The newest entry of `work`'s root before entry `answer` that ends a run (an assistant message that called no tool), or 0 when none
   * does: the jobs of the run that `answer` ends were made after it. A hand-over steered into a run after its job started has a
   * submission above that job's conversation, so the run's jobs are read from here.
   */
  runStart(work: string, answer: number): Promise<number>;
  /** Resolves when `work`'s root has no run. */
  idle(work: string, context: Context): Promise<void>;
  /**
   * The entries of `work`'s root after entry `after`, oldest first: each input with who sent it (the `from` of its entry), and each answer
   * that ends a run (an assistant message that called no tool) with its text.
   */
  since(work: string, after: number): Promise<RootItem[]>;
  /**
   * Calls `change` on each settle of an input of `work`'s root, end of a task of its root (such as a job's delivery) and change of one of
   * `jobs`' `rlm.child` documents; returns the stop.
   */
  watch(work: string, jobs: readonly number[], change: () => void): () => void;
  /** Whether pi-host is shutting down, when a call to another thread fails because its file closed and the task must wait for the restart. */
  closing(): boolean;
}

/** How many agent messages each thread has sent this comm thread, by sender thread id; the hand-over compares it before and after. */
export const CommHeardDoc = defineDoc<{ from: Record<string, number> }>({
  kind: "comm.heard",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ from: {} }),
  checkpointWhen: () => true,
});

/** Counts one agent message from `from` in the comm thread's root, after its admission. */
export async function noteHeard(tx: Tx, from: string): Promise<void> {
  const doc = await tx.doc(CommHeardDoc, ROOT_CONVERSATION_ID);
  doc.from[from] = (doc.from[from] ?? 0) + 1;
}

/**
 * How many `edit_message` calls of this thread went through, by the room of the edited post (`room-tools.ts`). A work thread answers a
 * handed task by editing the comm thread's post, so a hand-over compares its room's count before and after, as it does `comm.heard`.
 * In the 14 days to 11-30 a work thread sent its comm thread 249 agent messages that only said an edit was in, and they started 235 comm
 * turns, 47 of them cold, for $105.24 (~/work/p467-prompt-slop/edit-report/REPORT.md).
 */
export const RoomEditsDoc = defineDoc<{ rooms: Record<string, number> }>({
  kind: "room.edits",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ rooms: {} }),
  checkpointWhen: () => true,
});

/** Counts one edit that went through on a post of `room`, in the root of the thread that made it. */
export async function noteEdited(tx: Tx, room: string): Promise<void> {
  const doc = await tx.doc(RoomEditsDoc, ROOT_CONVERSATION_ID);
  doc.rooms[room] = (doc.rooms[room] ?? 0) + 1;
}

/** When this comm thread last handed its work thread a task, by pi-host's clock; a post later in that turn is refused (`comm-guard.ts`). */
export const CommHandedDoc = defineDoc<{ at: number }>({
  kind: "comm.handed",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ at: 0 }),
  checkpointWhen: () => true,
});

/** Notes a hand-over at `at` in the comm thread's root, in the commit that creates its `comm.hand` task. */
export async function noteHanded(tx: Tx, at: number): Promise<void> {
  (await tx.doc(CommHandedDoc, ROOT_CONVERSATION_ID)).at = at;
}

/**
 * The newest notice each work thread's hand-overs sent this comm thread, with its request id. A notice with the same text as the newest one
 * goes out only under that request id, so a rerun of its phase still sends it and a later hand-over that ends on the same text sends none.
 */
export const CommNoticedDoc = defineDoc<{ from: Record<string, { requestId: string; text: string }> }>({
  kind: "comm.noticed",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ from: {} }),
  checkpointWhen: () => true,
});

export type HandInput = { work: string } & CommSubmit;
/**
 * `edited` is the work thread's edit count for this room at the hand-over; a task from before 12-01 and one whose read failed have none.
 * `followed` marks a report the `follow` phase decided, which follows the work thread no further.
 */
type HandState =
  | { phase: "deliver" }
  | { phase: "wait"; submission: SubmissionId; heard: number; edited?: number }
  | {
    phase: "report"; submission?: SubmissionId; answer?: number; heard: number; edited?: number; followed?: true;
    status: "done" | "unanswered"; text: string; reason?: string; error?: string;
  }
  | Follow;
/**
 * A hand-over whose run started a job: the jobs it follows, the entry its jobs are read after (`from`, the end of the run before its run;
 * a checkpoint from before 12-03 has none and reads after `submission`) and the newest root entry already read (`seen`). `answer` and
 * `text` are the answer the notice carries: the newest run's that a followed job started, else the hand-over's own run's.
 */
type Follow = {
  phase: "follow"; submission: SubmissionId; from?: number; heard: number; edited?: number; jobs: number[]; seen: number; answer: number; text: string;
};
/** One entry of a work thread's root, as the follow phase reads it: an input and its sender, or the answer that ends a run. */
export type RootItem = { kind: "input"; entry: number; from?: string } | { kind: "answer"; entry: number; text: string };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Runs a call to another thread. While pi-host shuts down, that thread's file may close first, so the failure holds the phase until its own
 * harness closes and the restart reruns it; any other failure comes back as the error text.
 */
async function across<T>(host: CommHost, signal: AbortSignal, run: () => Promise<T>): Promise<{ value: T } | { error: string }> {
  try {
    return { value: await run() };
  } catch (error) {
    if (!host.closing() && !signal.aborted) return { error: messageOf(error) };
    await new Promise((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    throw error;
  }
}

export const HAND_TASK = "comm.hand";

/** The work thread's edit count for the room of the comm thread this task runs in, or undefined when the thread is no comm thread or the read failed. */
async function editedNow(host: CommHost, runtime: Pick<DocumentReader, "snapshot"> & { signal: AbortSignal }, work: string, ctx: Context): Promise<number | undefined> {
  const ref = await threadAgent(runtime, ctx);
  if (ref?.role !== "comm") return undefined;
  const read = await across(host, runtime.signal, () => host.edited(work, ref.room));
  return "value" in read ? read.value : undefined;
}

/** The notice a settled hand-over sends the comm thread, or none when the work thread already wrote back or edited a post of the comm thread's room. */
export function workNotice(name: string, s: { status: "done" | "unanswered"; text: string; reason?: string; error?: string }, replied: boolean): string | undefined {
  const who = `agent:${label(name)}`;
  const cancelled = s.status === "unanswered" && /abort|withdraw/i.test(s.reason ?? "");
  if (!cancelled && (s.status === "unanswered" || s.error)) return `[work-failed ${who}]\n\n${s.error || s.reason || "the work thread's run ended without an answer"}`;
  if (replied) return undefined;
  if (cancelled) return `[work-done: cancelled ${who}]`;
  return `[work-done: no-reply ${who}]${s.text ? `\n\nLast assistant text: ${s.text.slice(0, PREVIEW)}` : ""}`;
}

/** Whether the work thread sent this comm thread an agent message, or got an edit through on a post of its room, since the hand-over. */
async function replied(host: CommHost, runtime: Pick<DocumentReader, "snapshot"> & { signal: AbortSignal }, work: string, s: { heard: number; edited?: number }, ctx: Context): Promise<boolean> {
  const heard = (await runtime.snapshot(CommHeardDoc, ROOT_CONVERSATION_ID, ctx))?.from[work] ?? 0;
  // An edit the work thread got through on a post of this room since the hand-over carried its answer, so it is the report.
  const edited = s.edited === undefined ? undefined : await editedNow(host, runtime, work, ctx);
  return heard > s.heard || (s.edited !== undefined && edited !== undefined && edited > s.edited);
}

/** Waits for `promise`, or rejects with the abort's reason once `signal` aborts, which ends the phase's invocation. */
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  let stop = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    stop = () => signal.removeEventListener("abort", abort);
  });
  return Promise.race([promise, aborted]).finally(stop);
}

/**
 * Reads the work thread once its root has no run: which followed jobs still run, and the text the notice would carry. The root's entries
 * after `seen` split into runs, each its inputs up to the answer that ends it. A run that an input from a followed job started or joined
 * (its report, `[child-exited ...]` or agent message) belongs to the hand-over: its answer becomes the notice's text, and a job it starts is
 * followed too. A run for another hand-over's task or an owner's input changes neither, so the notice never carries text written for it.
 */
async function readFollow(host: CommHost, work: string, s: Follow): Promise<{ next: Follow; live: boolean }> {
  const jobs = await host.jobs(work, s.from ?? s.submission);
  const next: Follow = { ...s, jobs: [...s.jobs] };
  let ours = false;
  let start: number | undefined;
  for (const item of await host.since(work, s.seen)) {
    next.seen = Math.max(next.seen, item.entry);
    if (item.kind === "input") {
      start ??= item.entry;
      if (item.from !== undefined && next.jobs.some(id => agentIdOf(work, id) === item.from)) ours = true;
      continue;
    }
    if (ours) {
      next.answer = item.entry;
      next.text = item.text;
      for (const job of jobs) if (start !== undefined && job.id > start && job.id <= item.entry && !next.jobs.includes(job.id)) next.jobs.push(job.id);
    }
    ours = false;
    start = undefined;
  }
  return { next, live: jobs.some(job => job.live && next.jobs.includes(job.id)) };
}

function handTask(host: CommHost): Task<HandInput, HandState, null, object> {
  return defineTask<HandInput, HandState, null>({
    name: HAND_TASK,
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (task, runtime, ctx) => {
        const { work, text, requestId, whenBusy, entry } = task.input;
        const heard = await runtime.memo<number>("heard", (await runtime.snapshot(CommHeardDoc, ROOT_CONVERSATION_ID, ctx))?.from[work] ?? 0, ctx);
        const edited = await runtime.memo<number | null>("edited", await editedNow(host, runtime, work, ctx) ?? null, ctx);
        const sent = await across(host, runtime.signal, () => host.submit(work, { text, requestId, whenBusy, entry }));
        await runtime.commit(() => ({
          status: "running",
          checkpoint: "value" in sent ? { phase: "wait", submission: sent.value.submission, heard, ...(edited === null ? {} : { edited }) }
            : { phase: "report", heard, status: "unanswered", text: "", error: sent.error },
        }), ctx);
      },
      wait: async (task, runtime, ctx) => {
        const s = task.state.checkpoint;
        const waited = await across(host, runtime.signal, () => host.wait(task.input.work, s.submission, ctx));
        if ("error" in waited) {
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "report", submission: s.submission, heard: s.heard, status: "unanswered", text: "", error: waited.error } }), ctx);
          return;
        }
        const settled = waited.value;
        const answer = settled.status === "done" ? await host.answer(task.input.work, settled.answer as number) as (Message & { stopReason?: string; errorMessage?: string }) | undefined : undefined;
        const error = answer?.stopReason === "error" ? answer.errorMessage ?? "the work thread's last model call failed"
          : settled.status === "unanswered" && settled.detail !== undefined ? (typeof settled.detail === "string" ? settled.detail : JSON.stringify(settled.detail)) : undefined;
        await runtime.commit(() => ({
          status: "running",
          checkpoint: {
            phase: "report", submission: s.submission, heard: s.heard, ...(s.edited === undefined ? {} : { edited: s.edited }), status: settled.status,
            text: textOfMessage(answer),
            ...(settled.status === "done" ? { answer: settled.answer as number } : {}),
            ...(settled.status === "unanswered" ? { reason: settled.reason } : {}), ...(error ? { error } : {}),
          },
        }), ctx);
      },
      report: async (task, runtime, ctx) => {
        const s = task.state.checkpoint;
        const work = task.input.work;
        const notice = workNotice(host.name(work), s, await replied(host, runtime, work, s, ctx));
        if (notice?.startsWith("[work-done: no-reply") && !s.followed && s.submission !== undefined && s.answer !== undefined) {
          // The run that settled the task started a job, so the result is still to come and its last text says only that. The run's jobs
          // are read from the end of the run before it, so a hand-over steered in after the job started follows it too: on 12-02 such
          // hand-overs sent the run's first line at once in 4 runs (~/work/p467-prompt-slop/rows/work-done-notice/after-one-day.md).
          const answer = s.answer;
          const read = await across(host, runtime.signal, async () => {
            const from = await host.runStart(work, answer);
            return { from, jobs: (await host.jobs(work, from)).filter(job => job.id <= answer).map(job => job.id) };
          });
          const { from, jobs } = "value" in read ? read.value : { from: s.submission, jobs: [] };
          if (jobs.length) {
            await runtime.commit(() => ({
              status: "running",
              checkpoint: {
                phase: "follow", submission: s.submission!, from, heard: s.heard, ...(s.edited === undefined ? {} : { edited: s.edited }),
                jobs, seen: answer, answer, text: s.text,
              },
            }), ctx);
            return;
          }
        }
        // Hand-overs steered into one run of the work thread settle on its one answer, and a later run can end on the same text: on 11-23
        // agent factory's #sw-factory-build comm thread got the same no-reply text for 2 to 6 hand-overs at once. One notice per text goes out.
        const requestId = `n:${work}:${s.answer !== undefined ? `a${s.answer}` : s.submission ?? `task-${runtime.taskId}`}`;
        let fresh = false;
        if (notice) {
          await runtime.commit(async tx => {
            const noticed = await tx.doc(CommNoticedDoc, ROOT_CONVERSATION_ID);
            const last = noticed.from[work];
            fresh = last === undefined || last.text !== notice || last.requestId === requestId;
            if (fresh) noticed.from[work] = { requestId, text: notice };
            return undefined;
          }, ctx);
        }
        if (notice && fresh) {
          const sent = await across(host, runtime.signal, () => host.submit(host.thread, {
            text: notice, requestId, whenBusy: "steer", entry: { kind: "agent.message", data: { from: work, via: "work.done" } },
          }));
          if ("error" in sent) runtime.report(new Error(`the work-done notice was not admitted: ${sent.error}`));
        }
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
      },
      // Follows the work thread after a run that started a job, until a reply or edit ends the hand-over or a read finds every followed job
      // over; the report phase then sends the notice with the text `readFollow` picked. Each read waits for the root to have no
      // run, and a read that finds things still running waits for the next settle of a root input, end of a root task or change of a
      // followed job's `rlm.child` document. A restart reruns the phase from its last checkpoint, which reads the same state again.
      follow: async (task, runtime, ctx) => {
        const s = task.state.checkpoint;
        const work = task.input.work;
        const report = (answer: number, text: string) => runtime.commit(() => ({
          status: "running",
          checkpoint: {
            phase: "report", submission: s.submission, answer, heard: s.heard, ...(s.edited === undefined ? {} : { edited: s.edited }), followed: true,
            status: "done", text,
          },
        }), ctx);
        for (;;) {
          let change = () => {};
          const changed = new Promise<void>(resolve => { change = resolve; });
          const stop = host.watch(work, s.jobs, () => change());
          try {
            const read = await across(host, runtime.signal, async () => {
              await unlessAborted(host.idle(work, ctx), runtime.signal);
              return await replied(host, runtime, work, s, ctx) ? undefined : await readFollow(host, work, s);
            });
            // A failed read of the work thread, as when its file is gone, sends the newest text it has rather than leave the hand-over open.
            // A reply or edit goes to the report phase too, which then sends nothing.
            if ("error" in read || !read.value) {
              await report(s.answer, s.text);
              return;
            }
            const { next, live } = read.value;
            if (!live) {
              await report(next.answer, next.text);
              return;
            }
            if (JSON.stringify(next) !== JSON.stringify(s)) {
              await runtime.commit(() => ({ status: "running", checkpoint: next }), ctx);
              return;
            }
            await unlessAborted(changed, runtime.signal);
          } finally {
            stop();
          }
        }
      },
    },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });
}

/** The comm extension of one thread file: the hand-over task, which any thread may run, and `stop_work`, which only a comm thread loads. */
export function commExtension(host: CommHost): { extension: Extension; hand: Task<HandInput, HandState, null, object> } {
  const hand = handTask(host);
  const stopWork = defineTool({
    name: STOP_WORK_TOOL,
    description: "Stop the turn your agent's work thread is running now and drop the inputs queued for it. Its subagents keep running. " +
      "Use it when the owner asks to stop the work, or the work thread is doing the wrong thing; to change course, send it a steer instead.",
    parameters: Type.Object({}),
    deferred: true,
    // An abort of an idle conversation does nothing, so a rerun after a crash is harmless.
    replay: "safe",
    execute: async (_args, api, context) => {
      const ref = await threadAgent(api, context);
      if (ref?.role !== "comm") return { output: [{ type: "text", text: "stop_work works only in a comm thread." }], isError: true };
      await host.abort(ref.work);
      return { output: [{ type: "text", text: `Stopped the work thread ${ref.work}.` }] };
    },
  });
  return { extension: defineExtension({ name: "comm", tools: [stopWork], tasks: [hand] }), hand };
}
