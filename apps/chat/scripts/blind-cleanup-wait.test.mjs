// node --test --test-force-exit --test-isolation=none apps/chat/scripts/blind-cleanup-wait.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { JOB_AGE_MS, LIMIT_MS, waitForJobs } from "./blind-cleanup-wait.mjs";

const WORK = "11111111-2222-3333-4444-555555555555";
const COMM = "aaaaaaaa-2222-3333-4444-555555555555";

/** A made-up chat server on a free port: `jobs(thread)` answers each jobs read, and `fail` turns every read into a 500. */
async function server(jobs) {
  const state = { jobs, fail: false, reads: [] };
  const http = createServer((request, response) => {
    state.reads.push(request.url);
    if (state.fail) return response.writeHead(500).end();
    const body = request.url === "/api/agents?test=1"
      ? [{ id: "ag_x", thread: WORK, comm: [{ room: "ch_1", thread: COMM }] }, { id: "ag_other", thread: "not-mine" }]
      : state.jobs(request.url.split("/")[3]);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise(done => http.listen(0, "127.0.0.1", done));
  state.url = `http://127.0.0.1:${http.address().port}`;
  state.close = () => http.close();
  return state;
}

/** A clock that only moves when the wait sleeps, so no test sleeps for real. */
function clock() {
  let t = 1_800_000_000_000;
  const lines = [];
  return { lines, now: () => t, sleep: async ms => { t += ms; }, log: line => lines.push(line) };
}

test("a comm thread's job 57 s old holds the archive about 3 s, and another agent's threads are not read", async () => {
  const c = clock();
  const at = c.now();
  const s = await server(thread => thread === COMM
    ? [{ parent: null, createdAt: at }, { parent: `${COMM}:1`, createdAt: at - 57_000 }]
    : [{ parent: null, createdAt: 1 }]);
  const waited = await waitForJobs(s.url, ["ag_x"], c);
  s.close();
  assert.equal(waited, 3_000);
  assert.ok(s.reads.some(r => r.includes(WORK)) && s.reads.some(r => r.includes(COMM)) && !s.reads.some(r => r.includes("not-mine")));
  assert.match(c.lines[0], /^cleanup wait: the newest job of the test agents is 57 s old, holding the archive 3 s \(stopgap/);
});

test("a job 61 s old and no job hold the archive 0 ms", async () => {
  for (const jobs of [[{ parent: "x", createdAt: -61_000 }], [{ parent: null, createdAt: 0 }]]) {
    const c = clock();
    const at = c.now();
    const s = await server(() => jobs.map(job => ({ ...job, createdAt: at + job.createdAt })));
    assert.equal(await waitForJobs(s.url, ["ag_x"], c), 0);
    s.close();
    assert.deepEqual(c.lines, []);
  }
});

test("a job that starts during the wait is read again and waited for", async () => {
  const c = clock();
  const first = c.now() - 50_000;
  const s = await server(() => c.now() - first < 60_000 ? [{ parent: "x", createdAt: first }] : [{ parent: "x", createdAt: first }, { parent: "x", createdAt: first + 55_000 }]);
  assert.equal(await waitForJobs(s.url, ["ag_x"], c), 65_000);
  s.close();
  assert.equal(c.lines.length, 2);
});

test("jobs that cannot be read hold the archive 60 s once", async () => {
  const c = clock();
  const s = await server(() => []);
  s.fail = true;
  assert.equal(await waitForJobs(s.url, ["ag_x"], c), JOB_AGE_MS);
  s.close();
  assert.equal(c.lines.length, 1);
  assert.match(c.lines[0], /^cleanup wait: cannot read the test agents' jobs \(GET \/api\/agents\?test=1: 500\), holding the archive 60 s once/);
});

test("new jobs that keep starting are held 5 minutes at most, then the archive goes ahead with one line", async () => {
  const c = clock();
  const s = await server(() => [{ parent: "x", createdAt: c.now() - 1_000 }]);
  assert.equal(await waitForJobs(s.url, ["ag_x"], c), LIMIT_MS);
  s.close();
  assert.equal(c.lines.filter(line => /archiving anyway/.test(line)).length, 1);
  assert.match(c.lines.at(-1), /^cleanup wait: a job of the test agents is still under 60 s old after 5 min, archiving anyway/);
});

test("no agent id reads nothing and waits 0 ms", async () => {
  const s = await server(() => []);
  assert.equal(await waitForJobs(s.url, [undefined], clock()), 0);
  s.close();
  assert.deepEqual(s.reads, []);
});
