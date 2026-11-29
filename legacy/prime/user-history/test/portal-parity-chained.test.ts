// 10-20: staging runs of Portal matches crawler started POST /v1/jobs/{job_id}/cancel together with the reads of the same job, and when the cancel won, GET /v1/jobs/{job_id}/results read a cancelled job and answered 502 upstream_error, so staging_working_pct read 99.4%.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BATCH_DEADLINE_MS, BATCH_POLL_MS, QUERY_CHAINS, chainOf, batchRowsBroken, buildRequest, firstItemId, inScope, parseScope, readsThenWrites, untilBatchEnds, type Operation } from "../scripts/duties/portal-parity.ts";

test("no chained write starts before every chained read of the run has answered", async () => {
  const log: string[] = [];
  const entries = [["POST /v1/jobs/{job_id}/cancel"], ["GET /v1/jobs/{job_id}/results"], ["DELETE /v1/batch/snapshot/{snapshot_id}"], ["GET /v1/jobs/{job_id}"]] as const;
  const results = await readsThenWrites(entries, async ([op]) => {
    log.push(`start ${op}`);
    await new Promise(resolve => setTimeout(resolve, op.startsWith("GET ") ? 20 : 0));
    log.push(`end ${op}`);
    return op;
  });
  const firstWrite = log.findIndex(line => line.startsWith("start ") && !line.startsWith("start GET "));
  const lastRead = log.findLastIndex(line => line.startsWith("end GET "));
  assert.ok(lastRead < firstWrite, log.join("\n"));
  assert.deepEqual(results, ["GET /v1/jobs/{job_id}/results", "GET /v1/jobs/{job_id}", "POST /v1/jobs/{job_id}/cancel", "DELETE /v1/batch/snapshot/{snapshot_id}"]);
});

// 10-28: note_detail's fixed docs example had no current Xiaohongshu xsec_token, so it answered 502; a note from an explore answer opens.
test("note_detail takes its note_id from the first note of this run's explore answer", () => {
  const chain = QUERY_CHAINS["GET /v1/xiaohongshu/note_detail"]!;
  assert.equal(chain.from, "GET /v1/xiaohongshu/explore");
  assert.deepEqual(chain.query({ data: [{ id: "6a8f9ae4000000001803c2f0" }, { id: "other" }] }, {}), { note_id: "6a8f9ae4000000001803c2f0" });
  assert.equal(firstItemId({ data: { items: [{ id: "6ab90fef000000000b0074a1" }] } }), "6ab90fef000000000b0074a1");
  assert.equal(chain.query({ data: [] }, {}), undefined);
  assert.equal(firstItemId(null), undefined);
});

// 11-04: post_comment_replies' docs example token was 7.2 days old and Facebook answered field_exception; 11-19: crawler 837085764e needs the post url.
test("post_comment_replies takes feedback_id, expansion_token and the post url from this run's post_comments call", () => {
  const chain = QUERY_CHAINS["GET /v1/facebook/post_comment_replies"]!;
  assert.equal(chain.from, "GET /v1/facebook/post_comments");
  const items = [{ id: "1", extra: { feedback_id: "f1" } }, { id: "2", extra: { feedback_id: "f2", expansion_token: "t2" } }];
  const post = "https://www.facebook.com/photo/?fbid=1688249899339100";
  assert.deepEqual(chain.query({ data: { items } }, { post, max_pages: "1" }), { feedback_id: "f2", expansion_token: "t2", url: post });
  assert.equal(chain.query({ data: { items: [] } }, { post }), undefined);
});

// 10-29: the run read GET /v1/batch/snapshot/{snapshot_id} 0.8 s after the trigger and got 409 snapshot_not_ready while the job still ran.
test("the snapshot read waits for a progress answer that leaves starting and running", async () => {
  const statuses = ["starting", "running", "running", "ready"];
  const slept: number[] = [];
  const { reads, progress } = await untilBatchEnds(async () => ({ status: 200, body: { data: { status: statuses.shift() } } }), () => 0, async ms => { slept.push(ms); });
  assert.equal(reads, 4);
  assert.deepEqual(progress, { status: "ready" });
  assert.deepEqual(slept, [BATCH_POLL_MS, BATCH_POLL_MS, BATCH_POLL_MS]);
});

test("the progress poll stops on a failed progress answer and at the deadline", async () => {
  assert.deepEqual(await untilBatchEnds(async () => ({ status: 404, body: null }), () => 0, async () => {}), { reads: 1 });
  let clock = 0;
  const { reads } = await untilBatchEnds(async () => ({ status: 200, body: { data: { status: "running" } } }), () => clock, async ms => { clock += ms; });
  assert.equal(reads, BATCH_DEADLINE_MS / BATCH_POLL_MS + 1);
});

// 10-29: every row of the trigger docs example failed invalid_request, the job still ended ready, and the snapshot read scored as working.
test("a finished job whose every row failed is broken, and one with a ready row is not", () => {
  assert.equal(batchRowsBroken({ status: "ready", rows_total: 3, rows_ready: 0, rows_failed: 3 }), "every row of the job failed (rows_failed 3 of 3)");
  assert.equal(batchRowsBroken({ status: "ready", rows_total: 3, rows_ready: 1, rows_failed: 2 }), null);
  assert.equal(batchRowsBroken(undefined), null);
});

// 10-29 22:19Z: staging's docs show the snapshot read's default part=0 as an unticked example, the run sent it alone and got 400.
test("the snapshot read sends no optional default, and a one-of example with no default is still sent", () => {
  const snapshot: Operation = { parameters: [
    { name: "snapshot_id", in: "path", required: true },
    { name: "batch_size", in: "query", schema: {} },
    { name: "part", in: "query", schema: { default: 0 }, examples: { default: { value: 0 } } },
  ] };
  assert.deepEqual(buildRequest("GET /v1/batch/snapshot/{snapshot_id}", snapshot, { snapshot_id: "s_1" }), { method: "GET", path: "/v1/batch/snapshot/s_1", query: {} });
  const event: Operation = { parameters: [{ name: "id", in: "query", examples: { default: { value: "298448234317243" } } }, { name: "url", in: "query", example: "https://facebook.com/events/1" }] };
  assert.deepEqual(buildRequest("GET /v1/facebook/live/event", event), { method: "GET", path: "/v1/facebook/live/event", query: { id: "298448234317243" } });
});

test("a scoped run calls only the named operations, their job mode and the call that feeds them", () => {
  // 11-25: 9 of 11 whole reruns in a day wanted one or two routes and made about 1,300 /v1 calls per env each.
  assert.equal(parseScope([]), null);
  const google = parseScope(["--only", "get /v1/search/google", "--env", "prod"])!;
  assert.deepEqual([...google.only!], ["GET /v1/search/google"]);
  assert.deepEqual(google.envs, ["prod"]);
  assert.ok(inScope("GET /v1/search/google", google.only));
  assert.ok(!inScope("GET /v1/search/bing", google.only));
  assert.ok(inScope("GET /v1/anything", undefined));
  const note = parseScope(["--only", "GET /v1/xiaohongshu/note_detail", "--only", "GET /v1/instagram/user_feed"])!;
  assert.deepEqual(note.envs, ["prod", "staging"]);
  assert.ok(inScope("GET /v1/xiaohongshu/explore", note.only));
  assert.ok(inScope("GET /v1/instagram/user_feed job", note.only));
  // 11-26: the /v2 wrapped routes needed a rerun of their own, and the v2 note reads its id from an explore answer too.
  const v2Note = parseScope(["--only", "GET /v2/xiaohongshu/note"])!;
  assert.deepEqual([...v2Note.only!], ["GET /v2/xiaohongshu/note", "GET /v1/xiaohongshu/explore"]);
  // 11-29: staging serves note_detail and explore only under /v2/raw, so the raw note takes its id from the raw explore.
  const rawNote = parseScope(["--only", "GET /v2/raw/xiaohongshu/note_detail"])!;
  assert.deepEqual([...rawNote.only!], ["GET /v2/raw/xiaohongshu/note_detail", "GET /v2/raw/xiaohongshu/explore"]);
  const rawOps = new Map([["GET /v2/raw/xiaohongshu/note_detail", {}], ["GET /v2/raw/xiaohongshu/explore", {}]]);
  assert.equal(chainOf("GET /v2/raw/xiaohongshu/note_detail", rawOps)?.from, "GET /v2/raw/xiaohongshu/explore");
  assert.throws(() => parseScope(["--only", "/v1/search/google"]), /METHOD \/v1\/path/);
  assert.throws(() => parseScope(["--only", "GET /v1/search/google", "--env", "local"]), /--env takes prod or staging/);
  assert.deepEqual(parseScope(["--env", "staging"]), { only: undefined, envs: ["staging"] });
});
