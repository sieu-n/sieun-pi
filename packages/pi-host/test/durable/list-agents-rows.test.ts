/**
 * agent_observe.list_agents on a thread with thousands of rows. On 11-23 one list_agents built 2,558 rows in a single 5.1 s turn of pi-host's
 * event loop, and every command sent to pi-host in those seconds waited (~/work/pi-host-stalls/b-list-agents/report.md):
 * 1. A listing of 2,500 jobs and 200 open roots gives the loop a turn between rows, so it never holds the loop 100 ms, and it keeps every
 *    row and every field the caller saw before.
 * 2. A conversation with a new entry shows it in the next listing, and an unchanged one keeps its row.
 *
 * Both listings run in list-agents-worker.ts, a process without the test runner's async hook, as pi-host is; its header has the numbers.
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { LoopHold } from "../loop-hold.ts";
import type { Listed, Row } from "./list-agents-worker.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-list-agents-rows-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const JOBS = 2_500;
const ROOTS = 200;
/**
 * The bound the stall goal sets for a cheap command while a listing runs is 300 ms; a 10 ms timer here may run at most 100 ms late, the
 * thread's wait for a CPU left out.
 */
const LATE_MS = 100;
/** The fields of a job's row, as the listing gave them before it gave the loop turns. */
const JOB_FIELDS = [
  "activeSessionId", "activity", "attachedClients", "cwd", "firstMessage", "isCompacting", "isCurrent", "isSessionActive", "isStreaming", "latestMessage",
  "messageCount", "parentActiveSessionId", "parentSessionId", "queuedCount", "relationship", "repliedSinceTask", "runtimeKind", "sessionId", "sessionName", "status",
];
/** The fields of another open root's row. */
const ROOT_FIELDS = [
  "activeSessionId", "activity", "attachedClients", "children", "cwd", "firstMessage", "isCompacting", "isCurrent", "isSessionActive", "isStreaming", "kind",
  "latestMessage", "messageCount", "queuedCount", "relationship", "runtimeKind", "sessionId", "sessionName", "status",
];

/** The two listings of the worker's own process, which ends before this returns, or with the test when `ended` fires first. */
async function listings(ended: AbortSignal): Promise<Listed> {
  const out = join(dir, "listed.json");
  const worker = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "list-agents-worker.ts"), dir, out, String(JOBS), String(ROOTS)], { stdio: ["ignore", "inherit", "pipe"], signal: ended });
  let stderr = "";
  worker.stderr.on("data", chunk => (stderr += String(chunk)));
  const [code] = await once(worker, "close");
  assert.equal(code, 0, `list-agents-worker.ts exited ${code}\n${stderr}`);
  return JSON.parse(readFileSync(out, "utf8")) as Listed;
}
const said = (what: string, hold: LoopHold<Row[]>): string =>
  `${what} held the loop ${Math.round(hold.heldMs)} ms (a 10 ms timer ran ${Math.round(hold.lateMs)} ms late at load ${loadavg()[0]!.toFixed(0)})`;

test("a listing of 2,500 jobs and 200 open roots keeps every row and field and never holds the loop 100 ms", { timeout: 300_000 }, async t => {
  const { work, jobs, roots, changed: { job, root }, first, second } = await listings(t.signal);

  console.log(said(`list_agents of ${first.value.length} rows in ${Math.round(first.ms)} ms`, first));
  assert.equal(first.value.length, JOBS + ROOTS);
  const byId = new Map(first.value.map(row => [row.sessionId, row]));
  for (const [i, id] of jobs.entries()) {
    const row = byId.get(`${work}:${id}`);
    assert.ok(row, `job ${i} has a row`);
    assert.deepEqual(Object.keys(row).sort(), JOB_FIELDS);
    assert.equal(row.relationship, "child");
    assert.equal(row.messageCount, 2);
    assert.equal(row.firstMessage, `Build page ${i}.`);
    assert.equal(row.latestMessage?.text, `Page ${i} is built.`);
    assert.equal(row.repliedSinceTask, false);
  }
  for (const [i, id] of roots.entries()) {
    const row = byId.get(id);
    assert.ok(row, `root ${i} has a row`);
    assert.deepEqual(Object.keys(row).sort(), ROOT_FIELDS);
    assert.equal(row.relationship, "sibling");
    assert.equal(row.messageCount, 10);
    assert.equal(row.firstMessage, `Ask 0 of root ${i}.`);
    assert.equal(row.latestMessage?.text, `Answer 9 of root ${i}.`);
  }
  assert.ok(first.heldMs < LATE_MS, said(`list_agents of ${first.value.length} rows`, first));

  console.log(said(`the second list_agents in ${Math.round(second.ms)} ms`, second));
  assert.ok(second.heldMs < LATE_MS, said("the second list_agents", second));
  const changed = new Map(second.value.map(row => [row.sessionId, row]));
  const jobRow = changed.get(`${work}:${job}`)!;
  assert.equal(jobRow.messageCount, 3);
  assert.equal(jobRow.latestMessage?.text, "Add a footer.");
  const rootRow = changed.get(root)!;
  assert.equal(rootRow.messageCount, 11);
  assert.equal(rootRow.latestMessage?.text, "Root 3 has news.");
  const unchanged = (rows: Row[]) => rows.filter(row => row.sessionId !== `${work}:${job}` && row.sessionId !== root);
  assert.deepEqual(unchanged(second.value), unchanged(first.value));
});
