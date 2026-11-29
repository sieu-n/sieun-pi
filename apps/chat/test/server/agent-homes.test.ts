import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { agentHomes, commitShas, homeReads, type Build, type HomeRead } from "../../scripts/duties/agent-homes.ts";

const PI = "/home/sieun/src/sieun-pi";
const APP = "/home/sieun/Documents/Github/auto-sns-agent";
const portal = { id: "ag_api-portal", name: "API portal" };
const build = (job: string, folder: string, sha = "336e40e8f"): Build => ({ job, name: `job ${job}`, sha, folder });
const read = (builds: readonly Build[] | null, extra: Partial<HomeRead> = {}): HomeRead => ({ agent: portal, home: PI, builds, ...extra });

test("an agent whose jobs commit in another folder than its home is red, and the item names the agent, both folders, a commit and its job", () => {
  const out = agentHomes([read([build("t:5", APP), build("t:6", APP, "865e66186"), build("t:7", APP, "aa96299e7"), build("t:8", APP, "40d4571ef")])]);
  assert.deepEqual(out.light, { label: "agents whose jobs build outside their home", value: 1, target: "at most 0", color: "red" });
  assert.deepEqual(out.counts, { agents_home_wrong: 1, agents_home_measured: 1, agents_home_not_measured: 0, commits_not_placed: 0 });
  assert.equal(out.flagged.length, 1);
  const [flag] = out.flagged;
  assert.deepEqual({ kind: flag!.kind, sig: flag!.sig, item: flag!.item }, { kind: "home_wrong", sig: "ag_api-portal/home", item: "ag_api-portal" });
  assert.match(flag!.excerpt, /^API portal \(ag_api-portal\): its home is \/home\/sieun\/src\/sieun-pi, /);
  assert.match(flag!.excerpt, /of its jobs that committed in 24 h, 4 of 4 did so in \/home\/sieun\/Documents\/Github\/auto-sns-agent, such as 336e40e8f by "job t:5", and 0 in its home$/);
});

test("an agent whose jobs commit in its home is green, also when fewer of them commit in another folder", () => {
  const out = agentHomes([read([build("t:5", PI), build("t:6", PI), build("t:7", APP)])]);
  assert.equal(out.light.color, "green");
  assert.equal(out.light.value, 0);
  assert.deepEqual(out.flagged, []);
  assert.equal(out.counts.agents_home_measured, 1);
});

test("a job counts once per folder however many commits it made there", () => {
  const out = agentHomes([read([build("t:5", APP, "aaaaaaa"), build("t:5", APP, "bbbbbbb"), build("t:5", APP, "ccccccc"), build("t:6", PI), build("t:7", PI)])]);
  assert.equal(out.light.color, "green");
});

test("an agent with no commit in the window is not measured, and the light is amber when no agent was measured", () => {
  const quiet = agentHomes([read([]), read(null, { agent: { id: "ag_5180-designer", name: "5180 designer" } })]);
  assert.deepEqual(quiet.light, { label: "agents whose jobs build outside their home", value: "not measured", target: "at most 0", color: "amber" });
  assert.deepEqual(quiet.counts, { agents_home_wrong: 0, agents_home_measured: 0, agents_home_not_measured: 2, commits_not_placed: 0 });
  assert.deepEqual(quiet.flagged, [{ kind: "home_not_measured", sig: "homes/not-measured",
    excerpt: "2 agents had no commit by a job in 24 h, so their home is not measured: API portal (no commit), 5180 designer (this box holds none of its threads)" }]);

  const mixed = agentHomes([read([]), read([build("t:5", PI)], { agent: { id: "ag_agent-factory", name: "agent factory" } })]);
  assert.equal(mixed.light.color, "green");
  assert.deepEqual([mixed.counts.agents_home_measured, mixed.counts.agents_home_not_measured], [1, 1]);
});

test("a work thread that runs in another folder than the record's home is red, and the same folder does not measure an agent", () => {
  const moved = agentHomes([read([], { threadFolder: APP })]);
  assert.equal(moved.light.color, "red");
  assert.match(moved.flagged[0]!.excerpt, /its home is \/home\/sieun\/src\/sieun-pi, .*, and its work thread runs in \/home\/sieun\/Documents\/Github\/auto-sns-agent$/);
  const same = agentHomes([read([], { threadFolder: PI })]);
  assert.equal(same.light.color, "amber");
  assert.equal(same.counts.agents_home_not_measured, 1);
});

test("commitShas reads the lines a commit prints, and no line of a log or a fetch", () => {
  assert.deepEqual(commitShas("[main 1a2b3c4] fix(x): y\n 1 file changed, 2 insertions(+)\n"), ["1a2b3c4"]);
  assert.deepEqual(commitShas("[detached HEAD 9f8e7d6c5] wip\n[main (root-commit) 0a1b2c3] first\n"), ["9f8e7d6c5", "0a1b2c3"]);
  assert.deepEqual(commitShas("0 [main b36c226] Add probe notes\n 1 file changed, 1 insertion(+)\n create mode 100644 notes.md\n"), ["b36c226"]);
  assert.deepEqual(commitShas("rc 0 To https://github.com/sieu-n/sieun-pi.git\n   f840bd166..b6440af18  HEAD -> main\n"), ["b6440af18"]);
  assert.deepEqual(commitShas("Committed 2 file(s) as 336e40e8f on dev/sieun\n"), ["336e40e8f"]);
  assert.deepEqual(commitShas("To https://github.com/sieu-n/sieun-pi.git\n   a2bfdd909..3704e0ce2  HEAD -> main\n3704e0ce2 feat: x\n"), ["3704e0ce2"]);
  assert.deepEqual(commitShas("From https://github.com/sieu-n/sieun-pi\n   68f9bec..d6c3ee5  main       -> origin/main\n"), []);
  assert.deepEqual(commitShas("68f9becfe feat(duties): d9 flags a box\nd6c3ee519 feat(apps/chat): a line\n 3 files changed, 9 insertions(+)\n"), []);
});

test("homeReads places each printed commit in the folder whose repo holds it, and leaves out a commit line a job only read", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-homes-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse("2026-11-24T00:00:00+09:00");
  const at = now - 3_600_000;
  const repo = (name: string): { folder: string; sha: string } => {
    const folder = join(dir, name);
    mkdirSync(folder);
    const git = (...args: string[]): string => execFileSync("git", ["-C", folder, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: `${at / 1000} +0000`, GIT_COMMITTER_DATE: `${at / 1000} +0000` },
    });
    git("init", "-q", "-b", "main");
    writeFileSync(join(folder, "AGENTS.md"), `# ${name}\n`);
    git("add", "AGENTS.md");
    git("commit", "-q", "-m", "first");
    return { folder, sha: git("rev-parse", "--short=9", "HEAD").trim() };
  };
  const home = repo("home");
  const other = repo("other");

  const indexFile = join(dir, "index.sqlite");
  const db = new DatabaseSync(indexFile);
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT NOT NULL);
    CREATE VIRTUAL TABLE entries USING fts5(text, thread UNINDEXED, conversation UNINDEXED, entry_id UNINDEXED, kind UNINDEXED, author UNINDEXED, at UNINDEXED, tokenize = 'unicode61 remove_diacritics 2');`);
  const thread = db.prepare("INSERT INTO threads (id, cwd) VALUES (?, ?)");
  const entry = db.prepare("INSERT INTO entries (text, thread, conversation, entry_id, kind, author, at) VALUES (?, ?, ?, ?, 'pi.tool-result', 'tool', ?)");
  thread.run("wrong", home.folder);
  thread.run("right", other.folder);
  thread.run("reader", home.folder);
  const committed = (sha: string): string => `[main ${sha}] first\n 1 file changed, 1 insertion(+)\n`;
  entry.run(committed(other.sha), "wrong", 7, 1, at + 2_000);
  entry.run(committed(other.sha), "right", 1, 2, at + 2_000);
  entry.run(committed(home.sha), "reader-job", 1, 3, at + 2_000);
  entry.run(committed(other.sha), "reader", 9, 4, at + 20 * 60_000);
  entry.run(committed(other.sha), "wrong", 8, 5, now + 60_000);
  db.close();

  const jobs = [
    { name: "portal check alert", thread: "wrong", conversation: 7, agent: { id: "ag_wrong" } },
    { name: "notes duty 261123-120000", thread: "reader-job", conversation: 1, agent: { id: "ag_reader" } },
  ];
  const server = createServer((req, res) => res.end(JSON.stringify(req.url === "/api/jobs" ? jobs : { projects: [{ path: other.folder }] }))).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));

  const agents = [
    { id: "ag_wrong", name: "wrong", home: home.folder, thread: "wrong" },
    { id: "ag_right", name: "right", home: other.folder, thread: "right" },
    { id: "ag_reader", name: "reader", home: home.folder, thread: "reader" },
    { id: "ag_mac", name: "mac", home: "/Users/nobody/repo", thread: "elsewhere" },
  ];
  const reads = await homeReads({ server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, indexFile, agents, now });
  assert.deepEqual(reads.map(one => [one.agent.id, one.builds, one.notPlaced]), [
    ["ag_wrong", [{ job: "wrong:7", name: "portal check alert", sha: other.sha, folder: other.folder }], 0],
    ["ag_right", [{ job: "right:1", name: "right's work thread", sha: other.sha, folder: other.folder }], 0],
    ["ag_reader", [{ job: "reader-job:1", name: "notes duty 261123-120000", sha: home.sha, folder: home.folder }], 1],
    ["ag_mac", null, 0],
  ]);

  const out = agentHomes(reads);
  assert.equal(out.light.color, "red");
  assert.deepEqual(out.counts, { agents_home_wrong: 1, agents_home_measured: 3, agents_home_not_measured: 1, commits_not_placed: 1 });
  assert.deepEqual(out.flagged.map(flag => flag.kind), ["home_wrong", "home_not_measured"]);
  assert.equal(out.flagged[0]!.excerpt,
    `wrong (ag_wrong): its home is ${home.folder}, the folder its threads and jobs load AGENTS.md and skills from, and of its jobs that committed in 24 h, 1 of 1 did so in ${other.folder}, such as ${other.sha} by "portal check alert", and 0 in its home`);
});
