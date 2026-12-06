/**
 * The per-job count of p610 (`screenJobs` of scripts/duties/ask-reads.ts): each job whose first screen file write fell in the window, and
 * whether the three read commands of the app repo's `.claude/rules/svelte.md` showed their text before that write. API portal asked on
 * 12-06 for this number per job with the job names (its step p404, target 0 a day), also on a day with no ask of the owner's.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { AgentStore } from "../../server/agent-store.ts";
import { allParts, codeWrites, extraScreenGlobs, holdsWhole, notScreenWhy, notShownWhy, skillFile, parseUiRule, readJournal, screenFlagged, screenJobs, type Call } from "../../scripts/duties/ask-reads.ts";

const dir = mkdtempSync(join(tmpdir(), "apps-chat-ask-reads-screen-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const repo = join(dir, "repo");
const data = join(dir, "data");
const threads = join(dir, "threads");
const swap = join(dir, "scratch/swap");
for (const folder of [join(repo, ".claude/rules"), join(data, "rooms"), threads, swap]) mkdirSync(folder, { recursive: true });

const RULE = [
  "---", "paths:", "  - '**/*.svelte'", "  - 'apps/*/src/**/*.css'", "  - 'packages/ui/src/**/*.{css,ts}'", "---", "", "# Svelte", "",
  "```sh",
  'node scripts/skills/real-screen.mjs "<kind of screen>"',
  "for s in workflows/virev-design workflows/virev-design/references/components.md; do node scripts/skills/read-skill.mjs $s; done",
  "for s in workflows/frontend-implementation stack/sveltekit; do node scripts/skills/read-skill.mjs $s; done",
  "```", "",
].join("\n");
writeFileSync(join(repo, ".claude/rules/svelte.md"), RULE);
const words = (name: string): string => Array.from({ length: 60 }, (_, at) => `${name} line ${at}: build the screen from the shared parts.`).join("\n");
const SKILLS = {
  "workflows/virev-design": words("virev-design"), "workflows/virev-design/references/components.md": words("components"),
  "workflows/frontend-implementation": words("frontend-implementation"), "stack/sveltekit": words("sveltekit"),
};
for (const [path, text] of Object.entries(SKILLS)) {
  const file = join(repo, ".agents/skills", path.endsWith(".md") ? path : `${path}/SKILL.md`);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
}
const rule = parseUiRule(RULE, join(repo, ".claude/rules/svelte.md"));

writeFileSync(join(data, "agents.json"), JSON.stringify({ v: 1, aliases: { "w-portal": "ag_portal", "rj-own": "ag_portal", "rj-duty": "ag_portal" }, agents: [
  { id: "ag_portal", slug: "portal", name: "API portal", room: "dm_portal", workThread: "w-portal", host: "us-metal02", home: repo, createdAt: 0, archived: false },
] }));
writeFileSync(join(data, "rooms.json"), JSON.stringify({ v: 1, feed: {}, rooms: [{ id: "dm_portal", kind: "dm", agent: "ag_portal", createdAt: 0, archived: false }] }));

const DAY = Date.UTC(2026, 11, 5);
const MIN = 60_000;
const db = new DatabaseSync(join(threads, "w-portal.sqlite"));
db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL); CREATE TABLE conversations (id INTEGER PRIMARY KEY, owner_conversation_id INTEGER, owner_task_id INTEGER); CREATE TABLE tasks (id INTEGER PRIMARY KEY, record TEXT); CREATE TABLE submissions (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT)");
const add = db.prepare("INSERT INTO entries (id, conversation_id, record) VALUES (?, ?, ?)");
let entry = 100;
add.run(entry++, 1, JSON.stringify({ model: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: DAY + MIN }] }));
function job(conv: number, name: string, calls: { name: string; args: Record<string, unknown>; result: string }[]): void {
  db.prepare("INSERT INTO tasks (id, record) VALUES (?, ?)").run(conv * 10, JSON.stringify({ input: { name } }));
  db.prepare("INSERT INTO conversations (id, owner_conversation_id, owner_task_id) VALUES (?, 1, ?)").run(conv, conv * 10);
  for (const call of calls) {
    const at = DAY + MIN * (entry - 90);
    add.run(entry, conv, JSON.stringify({ model: [{ role: "assistant", timestamp: at, content: [{ type: "toolCall", id: `c${entry}`, name: call.name, arguments: call.args }] }] }));
    add.run(entry + 1, conv, JSON.stringify({ model: [{ role: "toolResult", toolCallId: `c${entry}`, timestamp: at + 1, content: [{ type: "text", text: call.result }] }] }));
    entry += 2;
  }
}
const screen = { name: "bash", args: { command: 'node scripts/skills/real-screen.mjs "settings page"' }, result: "http://localhost:5174/app/settings" };
const design = { name: "bash", args: { command: "for s in workflows/virev-design workflows/virev-design/references/components.md; do node scripts/skills/read-skill.mjs $s; done" }, result: `${SKILLS["workflows/virev-design"]}\n${SKILLS["workflows/virev-design/references/components.md"]}` };
const build = { name: "bash", args: { command: "for s in workflows/frontend-implementation stack/sveltekit; do node scripts/skills/read-skill.mjs $s; done" }, result: `${SKILLS["workflows/frontend-implementation"]}\n${SKILLS["stack/sveltekit"]}` };
const write = (path: string) => ({ name: "write", args: { path, content: "<button class=\"x\">Save</button>" }, result: "Successfully wrote" });

job(5, "reads-first", [screen, design, build, write(join(repo, "apps/api-portal/src/A.svelte"))]);
job(6, "writes-first", [screen, write(join(repo, "apps/api-portal/src/C.svelte")), design, build]);
job(7, "swap-copy", [
  { name: "bash", args: { command: `node scripts/repo/agent/swap-in.mjs start ${swap} apps/api-portal/src/B.svelte packages/ui/src/x.ts` }, result: `apps/api-portal/src/B.svelte copied -> ${swap}/apps/api-portal/src/B.svelte\npackages/ui/src/x.ts new -> ${swap}/packages/ui/src/x.ts\n` },
  write(`${swap}/apps/api-portal/src/B.svelte`), screen, design, build,
]);
job(10, "swap-by-variable", [
  { name: "ipython", args: { code: `SW = "${swap}2"\nr = await bash("node scripts/repo/agent/swap-in.mjs start " + SW + " apps/api-portal/src/D.svelte")` }, result: `apps/api-portal/src/D.svelte copied -> ${swap}2/apps/api-portal/src/D.svelte\n` },
  { name: "ipython", args: { code: "for p_, fn in P.items():\n    fp = os.path.join(SW, p_); t = open(fp).read(); open(fp, 'w').write(fn(t))" }, result: "" },
  screen, design, build,
]);
job(11, "server-only", [write(join(repo, "packages/ui/src/server/x.ts")), write(join(repo, "packages/ui/src/a.test.ts"))]);
job(12, "server-then-screen", [write(join(repo, "packages/ui/src/server/y.ts")), screen, design, build, write(join(repo, "apps/api-portal/src/E.svelte"))]);
job(8, "cut-read", [screen, { ...design, args: { command: `${design.args.command} | head -40` }, result: design.result.slice(0, 1500) }, build, write(join(repo, "packages/ui/src/theme.css"))]);
job(9, "other-repo", [write("/home/someone/src/sieun-pi/apps/chat/web/src/App.svelte")]);
db.close();

/** A root job thread filed under the agent, whose first input names who started it, and which writes a component with no read first. */
function rootJob(id: string, data: { from: string; via: string }): void {
  const root = new DatabaseSync(join(threads, `${id}.sqlite`));
  root.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL); CREATE TABLE conversations (id INTEGER PRIMARY KEY, owner_conversation_id INTEGER, owner_task_id INTEGER); CREATE TABLE tasks (id INTEGER PRIMARY KEY, record TEXT); CREATE TABLE submissions (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT)");
  const at = DAY + 200 * MIN;
  root.prepare("INSERT INTO entries (id, conversation_id, record) VALUES (?, 1, ?)").run(10, JSON.stringify({ kind: "agent.message", data, model: [{ role: "user", content: [{ type: "text", text: "build it" }], timestamp: at }] }));
  root.prepare("INSERT INTO entries (id, conversation_id, record) VALUES (?, 1, ?)").run(11, JSON.stringify({ model: [{ role: "assistant", timestamp: at + 1, content: [{ type: "toolCall", id: "c11", name: "write", arguments: { path: join(repo, `apps/api-portal/src/lib/components/${id}.ts`), content: "export const x = 1;" } }] }] }));
  root.prepare("INSERT INTO entries (id, conversation_id, record) VALUES (?, 1, ?)").run(12, JSON.stringify({ model: [{ role: "toolResult", toolCallId: "c11", timestamp: at + 2, content: [{ type: "text", text: "Successfully wrote" }] }] }));
  root.close();
}
rootJob("rj-own", { from: "w-portal:5", via: "rlm.create_session" });
rootJob("rj-duty", { from: "ag_portal", via: "duty d5" });
const withComponents = { ...rule, globs: [...rule.globs, ...extraScreenGlobs(readFileSync(join(import.meta.dirname, "../../scripts/duties/ask-reads.md"), "utf8"))] };

test("a .ts file under an app's src/lib/components counts, and a root job counts only when a thread of the agent started it", () => {
  assert.ok(withComponents.globs.includes("apps/*/src/lib/components/**/*.ts"), "the definition adds the components glob the rule file lacks");
  const { agents, jobs } = screenJobs(new AgentStore(data), threads, withComponents, undefined, DAY, DAY + 24 * 60 * MIN);
  const own = jobs.find(one => one.thread === "rj-own")!;
  assert.deepEqual([own.name, own.firstWrite.path], ["job rj-own", "apps/api-portal/src/lib/components/rj-own.ts"]);
  assert.equal(jobs.some(one => one.thread === "rj-duty"), false, "a duty run is no thread of the agent");
  assert.deepEqual(agents[0]!.excludedNames, ["server-only", "job rj-duty (root job rj-duty started by duty d5)"]);
  assert.equal(screenJobs(new AgentStore(data), threads, rule, undefined, DAY, DAY + 24 * 60 * MIN).jobs.some(one => one.thread === "rj-own"), false, "without the components glob the .ts write is no screen file");
});

test("each job that wrote a screen file in the window is listed, with the reads that were missing or not shown before it", () => {
  const store = new AgentStore(data);
  const { agents, jobs } = screenJobs(store, threads, rule, undefined, DAY, DAY + 24 * 60 * MIN);
  const byName = new Map(jobs.map(one => [one.name, one]));
  assert.deepEqual([...byName.keys()].sort(), ["cut-read", "reads-first", "server-then-screen", "swap-by-variable", "swap-copy", "writes-first"]);
  assert.equal(byName.get("server-then-screen")!.firstWrite.path, "apps/api-portal/src/E.svelte", "a server module write before it is no first screen write");
  assert.deepEqual(byName.get("server-then-screen")!.missing, []);
  assert.equal(byName.get("swap-by-variable")!.firstWrite.path, "apps/api-portal/src/D.svelte", "a write through a variable in a cell that names the copy folder counts");
  const first = byName.get("reads-first")!;
  assert.deepEqual([first.missing, first.notShown], [[], []]);
  assert.equal(first.firstWrite.path, "apps/api-portal/src/A.svelte");
  const late = byName.get("writes-first")!;
  assert.deepEqual(late.missing, ["workflows/virev-design", "workflows/virev-design/references/components.md", "workflows/frontend-implementation", "stack/sveltekit"]);
  assert.equal(late.thread, "w-portal");
  assert.equal(late.conversation, 6);
  const swapped = byName.get("swap-copy")!;
  assert.equal(swapped.firstWrite.path, "apps/api-portal/src/B.svelte", "a write to a swap-in copy counts as its repo file");
  assert.deepEqual(swapped.missing, ["real-screen.mjs", "workflows/virev-design", "workflows/virev-design/references/components.md", "workflows/frontend-implementation", "stack/sveltekit"]);
  const cut = byName.get("cut-read")!;
  assert.deepEqual(cut.missing, []);
  assert.deepEqual(cut.notShown, ["workflows/virev-design (piped into head)", "workflows/virev-design/references/components.md (piped into head)"]);
  assert.deepEqual(agents.map(row => [row.name, row.state, row.jobs, row.withMiss]), [["API portal", "measured", 6, 4]]);
  assert.deepEqual([agents[0]!.excluded, agents[0]!.excludedNames], [1, ["server-only"]], "a job that wrote only a server folder file and a test is left out and counted beside");
  assert.deepEqual(agents[0]!.names, ["writes-first", "swap-copy", "swap-by-variable", "cut-read"]);
});

test("a day with no owner ask still gives one red row per agent with a miss, under the reads light, with the job names", () => {
  const store = new AgentStore(data);
  assert.equal(store.postsOf("dm_portal").length, 0);
  const rows = screenFlagged(screenJobs(store, threads, rule, undefined, DAY, DAY + 24 * 60 * MIN), DAY);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.color, "red");
  assert.equal(rows[0]!.kind, "screen_write_before_reads");
  assert.match(rows[0]!.excerpt, /^API portal: 4 of 6 jobs .*writes-first, swap-copy, swap-by-variable, cut-read\. 1 more job is left out: only server or test files, or a root job no thread of the agent started\.$/);
});

test("a job outside the window or an agent whose work thread is on another box reads as not counted or not measured, never 0", () => {
  const store = new AgentStore(data);
  assert.deepEqual(screenJobs(store, threads, rule, undefined, DAY + 2 * 24 * 60 * MIN, DAY + 3 * 24 * 60 * MIN).jobs, []);
  const away = screenJobs(store, join(dir, "no-threads"), rule, undefined, DAY, DAY + 24 * 60 * MIN);
  assert.equal(away.agents[0]!.state, "not_measured");
  assert.equal(screenFlagged(away, DAY)[0]!.color, "amber");
});

test("a kernel write the journal holds is placed on the call that ran it", () => {
  const journalDir = join(dir, "journal");
  mkdirSync(join(journalDir, "2026-12-05"), { recursive: true });
  writeFileSync(join(journalDir, "2026-12-05", "w-portal-5.jsonl"), `${JSON.stringify({ session_id: "w-portal-5", path: "apps/api-portal/src/Z.svelte", tool: "prime-kernel", ts: DAY + 11 * MIN + 5, blob: "x" })}\n${JSON.stringify({ session_id: "w-portal-5", path: "apps/api-portal/src/Y.svelte", tool: "commit.mjs format", ts: DAY + 10 * MIN, blob: "x" })}\n`);
  const journal = readJournal(journalDir, DAY, DAY + 24 * 60 * MIN)!;
  const { jobs } = screenJobs(new AgentStore(data), threads, rule, journal, DAY, DAY + 24 * 60 * MIN);
  // The record's time falls in the job's first call, the real-screen run, so no read came before it.
  const first = jobs.find(one => one.name === "reads-first")!.firstWrite;
  assert.deepEqual([first.path, first.how], ["apps/api-portal/src/Z.svelte", "the write journal (prime-kernel)"]);
  assert.deepEqual(jobs.find(one => one.name === "reads-first")!.missing, ["real-screen.mjs", "workflows/virev-design", "workflows/virev-design/references/components.md", "workflows/frontend-implementation", "stack/sveltekit"]);
});

test("a server module, a server folder file or a test the globs take is no screen file", () => {
  assert.deepEqual(["apps/a/src/routes/x/+server.ts", "apps/a/src/routes/x/+page.server.ts", "apps/a/src/hooks.server.ts", "apps/a/src/lib/server/db.ts", "packages/ui/src/money.test.ts", "apps/a/src/lib/X.svelte", "packages/ui/src/range-pick.ts", "apps/a/src/routes/x/+page.ts"].map(notScreenWhy),
    ["a SvelteKit server module", "a SvelteKit server module", "a SvelteKit server module", "a file in a server folder", "a test", undefined, undefined, undefined]);
});

test("the paths a cell or a command writes", () => {
  assert.deepEqual(codeWrites('p = f"{swap}/apps/a/src/X.svelte"\nopen(p, "w").write(t)'), [{ path: "{swap}/apps/a/src/X.svelte" }]);
  assert.ok(codeWrites("bash(\"cd apps/a && sed -i 's/a/b/' src/X.svelte\")").some(one => one.path === "src/X.svelte" && one.cd === "apps/a"));
  assert.deepEqual(codeWrites('await edit(path="apps/a/src/Y.svelte", old_str=o, new_str=n)'), [{ path: "apps/a/src/Y.svelte" }]);
  assert.deepEqual(codeWrites("cat apps/a/src/X.svelte | head"), []);
  assert.deepEqual(codeWrites('row = "<td><code>apps/a/src/X.svelte</code></td>"'), [], "a > in a cell's own string is no shell write");
  assert.deepEqual(codeWrites('r = await bash("echo hi > apps/a/src/X.svelte")'), [{ path: "apps/a/src/X.svelte" }]);
  assert.deepEqual(codeWrites("echo hi > apps/a/src/X.svelte", true), [{ path: "apps/a/src/X.svelte" }]);
});

test("why a read that ran showed no whole text", () => {
  const call = (command: string): Call => ({ id: "c", name: "bash", text: command, resultChars: 0, images: 0, ts: 0, entry: 0 });
  const read = { how: "skill" as const, path: "workflows/virev-design" };
  assert.equal(notShownWhy(call("node scripts/skills/read-skill.mjs workflows/virev-design > /dev/null"), "", read), "sent to /dev/null");
  assert.equal(notShownWhy(call("node scripts/skills/read-skill.mjs workflows/virev-design > ~/x.md"), "", read), "sent to a file");
  assert.equal(notShownWhy(call("for s in workflows/virev-design; do node scripts/skills/read-skill.mjs $s; done | tail -20"), "", read), "piped into tail");
  assert.equal(notShownWhy({ ...call('r = await bash("node scripts/skills/read-skill.mjs workflows/virev-design")\nprint(r.output[:3000])'), name: "ipython" }, "", read), "sliced in the code");
  assert.equal(notShownWhy(call("node scripts/skills/read-skill.mjs workflows/virev-design"), "text\n[Output truncated to last 2000 lines]", read), "cut by the tool's size limit");
  assert.equal(notShownWhy({ ...call('r2 = await bash("for s in workflows/virev-design; do node scripts/skills/read-skill.mjs $s; done")\nprint(len(r2.output))'), name: "ipython" }, "29706", read), "output kept in a variable, not printed whole");
  assert.equal(notShownWhy({ ...call('reads = await bash("node scripts/skills/read-skill.mjs workflows/virev-design")\nopen("/tmp/r.txt", "w").write(reads.output)'), name: "ipython" }, "", read), "sent to a file");
});

test("a read is shown whole when one result holds the file's text, or when every part read-skill.mjs cut it into ends in its own end line", () => {
  const text = SKILLS["workflows/virev-design"];
  assert.ok(holdsWhole(`[read-skill] header\n${text}\n[read-skill] end`, [text]));
  assert.ok(!holdsWhole(text.slice(0, 2000) + text.slice(-500), [text]), "a head and a tail with the middle cut is no whole read");
  assert.ok(holdsWhole(`${text.slice(0, 1500)}\n${text.slice(1500)}`, [text], true), "two prints of one saved read, joined, are whole");
  assert.ok(!holdsWhole(`${text.slice(0, 1500)}\n${"other output ".repeat(300)}\n${text.slice(-500)}`, [text], true), "other output in place of the middle is no whole read");
  const path = ".agents/skills/workflows/virev-design/SKILL.md";
  const part = (index: number, body: string): string => `[read-skill] ${path}: part ${index} of 2, ${body.length} of 3000 characters, up to the line "[read-skill] end of part ${index}".\n${body}[read-skill] end of part ${index} of 2 of ${path}.`;
  const one = part(1, "a".repeat(1500));
  const two = part(2, "b".repeat(1500));
  assert.ok(allParts([one, "other output", two], path));
  assert.ok(!allParts([one], path), "part 2 never came back");
  assert.ok(!allParts([one, part(2, "b".repeat(1500)).replace("b".repeat(800), "")], path), "part 2 came back cut");
  const short = `[read-skill] ${path}: ${text.length} characters, up to the line "[read-skill] end of ${path}". Print all of it.\n${text}\n[read-skill] General skill frontend-design, not printed here: run node scripts/skills/read-skill.mjs frontend-design once.\n[read-skill] end of ${path}, all ${text.length} characters.\n`;
  assert.ok(holdsWhole(short, [text]), "the short print of 12-06 with its end line holds the read whole");
  assert.ok(!holdsWhole(short.slice(0, 1200), [text]), "and a slice of it does not");
});

test("a general skill named in the command list is read from the general skills folder", () => {
  const general = join(dir, "general");
  mkdirSync(join(general, "frontend-design"), { recursive: true });
  writeFileSync(join(general, "frontend-design/SKILL.md"), "# Frontend design");
  assert.equal(skillFile(repo, "frontend-design", general), join(general, "frontend-design/SKILL.md"));
  assert.equal(skillFile(repo, "workflows/virev-design", general), join(repo, ".agents/skills/workflows/virev-design/SKILL.md"));
});
