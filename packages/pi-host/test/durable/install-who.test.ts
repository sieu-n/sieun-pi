/**
 * Only the platform agent's work thread installs pi-host: scripts/install-pi-host-box.mjs exits 2 before it builds anything when its
 * environment carries a job's tag or another thread's tag (`owner-tag.ts`), and goes on for the work thread, its check wakes and an untagged
 * terminal. The script finds the work thread at run time in GET /api/agents, as the one row whose `roles` holds "platform"; each run here
 * points PI_HOST_CHAT_URL at a stand-in chat on 127.0.0.1 that this test fills. Each run also points the script at an empty git repo and a
 * temp home, so a run that passes the check stops at `git rev-parse` with exit 1.
 */
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ownerTag } from "../../src/durable/owner-tag.ts";

const SCRIPT = join(import.meta.dirname, "../../../../scripts/install-pi-host-box.mjs");
const WORK_THREAD = "72ba1ed2-e04e-4284-a4da-3547edb6a3d9";
const OTHER_THREAD = "76b58e4d-b23b-49f9-aa73-625b4bbcdd64";
const REFUSAL = "install-pi-host-box: only agent factory's work thread installs pi-host. Push your commit and send its sha to your parent.";

const dir = mkdtempSync(join(tmpdir(), "install-who-"));
const repo = join(dir, "repo");
spawnSync("git", ["init", "-q", repo]);

type Row = { id: string; thread: string; roles?: string[] };
const platform = (id: string, thread: string): Row => ({ id, thread, roles: ["platform"] });
/** What the stand-in chat answers on GET /api/agents; each test sets it. */
let rows: Row[] = [];
const chat = createServer((request, response) => {
  if (request.method === "GET" && request.url === "/api/agents") response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rows));
  else response.writeHead(404).end();
});
let chatUrl = "";
before(async () => {
  await new Promise<void>(done => chat.listen(0, "127.0.0.1", done));
  chatUrl = `http://127.0.0.1:${(chat.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise(done => chat.close(done));
  rmSync(dir, { recursive: true, force: true });
});

/** This process's environment without the tags of the thread or job that runs the test, or its chat address. */
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(LC_PRIME_|PI_HOST_THREAD$|PI_HOST_CONVERSATION$|PI_HOST_CHAT_URL$)/.test(key)));

/** The tags a kernel of `thread` carries, as pi-host's rlm.ts sets them: the conversation is 1 at the root and the job's own below it. */
function kernel(thread: string, jobs: number[] = []): Record<string, string> {
  const { PATH: _path, ...tags } = ownerTag(thread, "", ":", "us-metal02", jobs);
  return { ...tags, PI_HOST_THREAD: thread, PI_HOST_CONVERSATION: String(jobs.at(-1) ?? 1) };
}

const defined = (tags: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(tags).filter((entry): entry is [string, string] => entry[1] !== undefined));

/** Runs the script without blocking this process, so the stand-in chat can answer it. */
function node(args: string[], env: Record<string, string | undefined>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, args, { env: { ...clean, PI_HOST_CHAT_URL: chatUrl, ...env } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  return new Promise(done => child.on("close", status => done({ status, stdout, stderr })));
}

async function install(tags: Record<string, string | undefined>, ...args: string[]) {
  const home = mkdtempSync(join(dir, "home-"));
  const result = await node([SCRIPT, "--repo", repo, "--home", home, "--ref", "HEAD", ...args], defined(tags));
  return { status: result.status, stderr: result.stderr, built: existsSync(join(home, ".local")) };
}

type Run = Awaited<ReturnType<typeof install>>;
const refused = (run: Run, reason?: RegExp): void => {
  assert.equal(run.status, 2, run.stderr);
  if (reason) {
    assert.ok(run.stderr.startsWith(REFUSAL), run.stderr);
    assert.match(run.stderr, reason);
  } else assert.equal(run.stderr.trim(), REFUSAL);
  assert.equal(run.built, false);
};
const passed = (run: Run): void => {
  assert.equal(run.status, 1, run.stderr);
  assert.ok(!run.stderr.includes(REFUSAL), run.stderr);
  assert.match(run.stderr, /git rev-parse/);
};

const standard = [{ id: "ag_other", thread: OTHER_THREAD }, platform("ag_agent-factory", WORK_THREAD)];

test("a job's kernel refuses in every mode that changes the box", async () => {
  rows = standard;
  for (const args of [[], ["--no-restart"], ["--prepare-only"]]) refused(await install(kernel(WORK_THREAD, [487746]), ...args));
});

test("a job that dropped its job tag still refuses by its conversation", async () => {
  rows = standard;
  refused(await install({ ...kernel(WORK_THREAD, [487746]), LC_PRIME_JOB: undefined }));
});

test("another agent's work thread, and its job, refuse", async () => {
  rows = standard;
  refused(await install(kernel(OTHER_THREAD)));
  refused(await install(kernel(OTHER_THREAD, [12])));
});

test("a Prime chat's kernel, tagged by sieun-rules kernel-own.py, refuses", async () => {
  rows = standard;
  refused(await install({ LC_PRIME_SESSION: "01a2330c-12b2-7751-a68a-216c29024026@us-metal02" }));
});

test("the platform agent's work thread passes", async () => {
  rows = standard;
  passed(await install(kernel(WORK_THREAD)));
});

test("the installer follows the platform role to another agent's work thread", async () => {
  rows = [{ id: "ag_agent-factory", thread: WORK_THREAD }, platform("ag_other", OTHER_THREAD)];
  passed(await install(kernel(OTHER_THREAD)));
  refused(await install(kernel(WORK_THREAD)));
});

test("no agent with the platform role refuses with the reason", async () => {
  rows = [{ id: "ag_agent-factory", thread: WORK_THREAD }, { id: "ag_other", thread: OTHER_THREAD, roles: [] }];
  refused(await install(kernel(WORK_THREAD)), /no agent holds the platform role/);
});

test("two agents with the platform role refuse with the reason", async () => {
  rows = [platform("ag_agent-factory", WORK_THREAD), platform("ag_other", OTHER_THREAD)];
  refused(await install(kernel(WORK_THREAD)), /2 agents hold the platform role in GET .*: ag_agent-factory, ag_other/);
});

test("a chat that does not answer refuses with the reason", async () => {
  rows = standard;
  const down = createServer();
  await new Promise<void>(done => down.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(down.address() as AddressInfo).port}`;
  await new Promise(done => down.close(done));
  refused(await install({ ...kernel(WORK_THREAD), PI_HOST_CHAT_URL: url }), /The installer lookup failed: GET .*\/api\/agents failed: .*ECONNREFUSED/);
});

test("a check wake a job set, tagged by apps/chat's jobTags, refuses", async () => {
  rows = standard;
  refused(await install({ LC_PRIME_SESSION: `${WORK_THREAD}@us-metal02`, LC_PRIME_JOB: `${WORK_THREAD}:487746`, PI_HOST_CONVERSATION: "487746" }));
});

test("a check wake of the work thread, tagged by apps/chat's runCheck, passes", async () => {
  rows = standard;
  passed(await install({ LC_PRIME_SESSION: `${WORK_THREAD}@us-metal02` }));
});

test("a terminal with no tag passes without asking the chat", async () => {
  rows = [];
  passed(await install({}));
});

test("--verify-loaded and --checks-only change nothing live and run from a job", async () => {
  rows = [];
  const job = kernel(WORK_THREAD, [487746]);
  const verify = await node([SCRIPT, "--verify-loaded", "--home", dir], job);
  assert.ok(!verify.stderr.includes(REFUSAL), verify.stderr);
  assert.match(verify.stdout, /loaded variables/);
  passed(await install(job, "--checks-only"));
});
