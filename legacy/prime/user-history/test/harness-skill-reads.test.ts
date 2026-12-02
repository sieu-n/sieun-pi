// d5 on 11-01 flagged prime:principle-sequence-verifiable-units as unread since 10-18, while er-truthset read it on 10-28 through
// f'/home/sieun/.prime/agent/skills/{n}/SKILL.md' with n taken from a list, a path the skills/<name> pattern never sees.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hostReads, markReads, measureHarness, OVERLAP_MIN, overlaps, READS_VERSION, transcriptReads, type ReadState, type Skill, type SkillRoot } from "../scripts/duties/harness-health.ts";

const roots: SkillRoot[] = [{ name: "prime", dir: "/skills", transcripts: true }];
const skill = (name: string): Skill => ({ id: `prime:${name}`, root: "prime", dir: `/skills/${name}`, description: "" });
const skills = [skill("principle-sequence-verifiable-units"), skill("arena")];
const since = Date.parse("2026-10-18T00:00:00Z");

const call = (ts: string, code: string) => ({ type: "message", timestamp: ts, message: { role: "assistant", content: [{ type: "toolCall", name: "ipython", arguments: { code } }] } });
const result = (ts: string, text: string) => ({ type: "message", timestamp: ts, message: { role: "toolResult", toolName: "ipython", content: [{ type: "text", text }] } });

async function reads(entries: object[], tracked = skills, under = roots): Promise<Record<string, string>> {
  const file = join(mkdtempSync(join(tmpdir(), "skill-reads-")), "session.jsonl");
  writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const state: ReadState = { version: READS_VERSION, offsets: {}, host: 0, reads: {} };
  return Object.fromEntries((await transcriptReads([file], tracked, under, since, state)).map(view => [view.path, view.ts]));
}

const repoRoots: SkillRoot[] = [{ name: "repo", dir: "/repo/.agents/skills", views: "@code/.agents/skills/", transcripts: true }];
const repoSkill = (id: string): Skill => ({ id: `repo:${id}`, root: "repo", dir: `/repo/.agents/skills/${id}`, description: "" });

test("a tool result that shows a skill's SKILL.md counts as a read, however the call built the path", async () => {
  const found = await reads([
    call("2026-10-28T20:36:56.000Z", "for n in ['principle-build-the-lever','principle-sequence-verifiable-units']:\n    p=f'/home/sieun/.prime/agent/skills/{n}/SKILL.md'\n    print('=====',n); print(open(p).read())"),
    result("2026-10-28T20:36:56.128Z", "===== principle-sequence-verifiable-units\n---\nname: principle-sequence-verifiable-units\ndescription: \"Apply to multi-step work.\"\ndisable-model-invocation: true\n---\n# Sequence work into verifiable units\n"),
  ]);
  assert.deepEqual(found, { "prime:principle-sequence-verifiable-units/": "2026-10-28T20:36:56.128Z" });
});

test("a skill name in a table or a diff of a SKILL.md is no read", async () => {
  const found = await reads([
    result("2026-10-28T20:00:00.000Z", "| principle-sequence-verifiable-units | Work has many steps. |\n"),
    result("2026-10-28T20:01:00.000Z", "@@ -1,3 +1,3 @@\n ---\n name: arena\n-description: old\n"),
  ]);
  assert.deepEqual(found, {});
});

test("a read before the window is no read", async () => {
  assert.deepEqual(await reads([result("2026-10-10T00:00:00.000Z", "---\nname: arena\ndescription: x\n---\n")]), {});
});

test("a repo skill read through rg of its reference or read-skill.mjs counts, and so does its view event (d5 11-13)", async () => {
  const tracked = [repoSkill("repo/skill-creation"), repoSkill("stack/dataviz"), repoSkill("stack/python")];
  const found = await reads([
    call("2026-11-09T09:06:00.000Z", "r=await bash(\"rg -n -i 'crawler' .agents/skills/repo/skill-creation/references/skill-map.md\")"),
    call("2026-11-08T10:59:00.000Z", "r=await bash('node scripts/skills/read-skill.mjs stack/dataviz 2>/dev/null | head -120')"),
  ], tracked, repoRoots);
  assert.deepEqual(found, { "repo:repo/skill-creation/": "2026-11-09T09:06:00.000Z", "repo:stack/dataviz/": "2026-11-08T10:59:00.000Z" });
  markReads(tracked, repoRoots, [...Object.entries(found).map(([path, ts]) => ({ path, ts })), { path: "@code/.agents/skills/stack/python/SKILL.md", ts: "2026-11-10T00:00:00.000Z" }]);
  assert.deepEqual(tracked.map(skill => skill.lastRead), ["2026-11-09T09:06:00.000Z", "2026-11-08T10:59:00.000Z", "2026-11-10T00:00:00.000Z"]);
});

// On 11-20 d5 counted prime:refine-harness as unread in 14 days, though its SKILL.md landed in b400228f 12 hours before the run.
test("a never-read skill added within 14 days stays out of unread_14d and is listed as young", async () => {
  const dir = mkdtempSync(join(tmpdir(), "young-skills-"));
  for (const name of ["young", "old", "unknown"]) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} skill.\n---\n`);
  }
  const now = Date.parse("2026-11-20T19:33:00Z");
  const added: Record<string, number> = { young: Date.parse("2026-11-20T07:07:19Z"), old: Date.parse("2026-10-01T00:00:00Z") };
  const output = await measureHarness({ roots: [{ name: "prime", dir, transcripts: true }], views: async () => [], dataDir: mkdtempSync(join(tmpdir(), "young-data-")), now,
    cache: async () => ({ metrics: {}, flagged: [] }), history: async () => ({ owner: [], refines: [] }), commitTime: async () => undefined, harnessFixes: new Map(),
    transcripts: async () => [], hostIndex: hostIndex([]), added: async skillDir => added[skillDir.split("/").pop()!], smoke: { python: "python3" } });
  assert.equal(output.metrics.unread_14d, 2);
  assert.deepEqual(output.flagged!.filter(slice => slice.kind === "unread_14d").map(slice => slice.excerpt.split(" ")[0]), ["prime:old", "prime:unknown"]);
  assert.deepEqual(output.flagged!.filter(slice => slice.kind === "unread_young").map(slice => slice.excerpt),
    ["prime:young has no read yet, but its SKILL.md was added 2026-11-20, so unread_14d counts it from 2026-12-04"]);
});

test("auto-sns-agent's routing line makes no two skills overlap (d5, 11-30)", () => {
  const described = (id: string, description: string): Skill => ({ ...repoSkill(id), description });
  const pairs = overlaps([
    described("stack/convex", "Use when you plan, change, review or debug anything under convex/, and load it at plan time, before you read the code: the schema, tables and indexes, queries, mutations, actions, crons, auth, storage, and frontend wiring to Convex data."),
    described("stack/sveltekit", "Use when you plan, write, review or debug SvelteKit or Svelte 5 code, and load it at plan time, before you read the code: .svelte files, runes, .svelte.ts modules, routes, load functions, hooks, actions, SSR, forms, svelte.config.js and Tailwind 4."),
  ], OVERLAP_MIN);
  assert.deepEqual(pairs, []);
});

/** A pi-host index with the `entries` table of packages/pi-host/src/durable/index-db.ts, holding the given rows. */
function hostIndex(rows: { kind: string; at: string; text: string }[]): string {
  const file = join(mkdtempSync(join(tmpdir(), "host-index-")), "index.sqlite");
  const db = new DatabaseSync(file);
  db.exec(`CREATE VIRTUAL TABLE entries USING fts5(text, thread UNINDEXED, conversation UNINDEXED, entry_id UNINDEXED, kind UNINDEXED, author UNINDEXED, at UNINDEXED,
    tokenize = 'unicode61 remove_diacritics 2')`);
  const insert = db.prepare("INSERT INTO entries (text, thread, conversation, entry_id, kind, author, at) VALUES (?, 't', 1, ?, ?, 'a', ?)");
  rows.forEach((row, i) => insert.run(row.text, i + 1, row.kind, Date.parse(row.at)));
  db.close();
  return file;
}

// On 12-03 d5 flagged prime:principle-laziness-protocol as unread since 11-18, while sw factory threads read its SKILL.md for real work on
// 11-20, 11-22, 11-23 and 11-25 (devops guy's job below), because the read scan saw only Prime transcripts.
test("a sw factory thread's read of a SKILL.md in the pi-host index keeps the skill out of unread_14d", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-skills-"));
  for (const name of ["principle-laziness-protocol", "arena"]) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} skill.\n---\n`);
  }
  const index = hostIndex([
    { kind: "pi.assistant", at: "2026-11-25T19:55:44.135Z", text: `ipython ${JSON.stringify({ code: "r = await bash('cat /home/sieun/.prime/agent/skills/principle-laziness-protocol/SKILL.md | head -60')" })}` },
    { kind: "agent.message", at: "2026-11-26T00:00:00.000Z", text: "[task from parent] Read /home/sieun/.prime/agent/skills/arena/SKILL.md first." },
    { kind: "pi.assistant", at: "2026-11-26T00:01:00.000Z", text: "I will read skills/arena/SKILL.md next.\nwiki_read {\"path\":\"notes.md\"}" },
  ]);
  const output = await measureHarness({ roots: [{ name: "prime", dir, transcripts: true }], views: async () => [], dataDir: mkdtempSync(join(tmpdir(), "host-data-")),
    now: Date.parse("2026-12-02T19:30:00Z"), cache: async () => ({ metrics: {}, flagged: [] }), history: async () => ({ owner: [], refines: [] }), commitTime: async () => undefined,
    harnessFixes: new Map(), transcripts: async () => [], hostIndex: index, added: async () => Date.parse("2026-10-01T00:00:00Z"), smoke: { python: "python3" } });
  assert.deepEqual(output.flagged!.filter(slice => slice.kind === "unread_14d").map(slice => slice.excerpt.split(" ")[0]), ["prime:arena"]);
  assert.equal(output.metrics.unread_14d, 1);
  assert.equal(output.skills.find(skill => skill.id === "prime:principle-laziness-protocol")?.lastRead, "2026-11-25T19:55:44.135Z");
});

test("the pi-host scan reads frontmatter and skill loads, and each run reads only the rows after the last one", () => {
  const tracked = [skill("principle-sequence-verifiable-units"), skill("arena")];
  const index = hostIndex([
    { kind: "pi.tool-result", at: "2026-10-28T20:36:56.128Z", text: "---\nname: principle-sequence-verifiable-units\ndescription: x\n---\n" },
    { kind: "pi.user", at: "2026-10-28T21:00:00.000Z", text: '<skill name="arena" location="/skills/arena/SKILL.md">' },
  ]);
  const state: ReadState = { version: READS_VERSION, offsets: {}, host: 0, reads: {} };
  hostReads(index, tracked, roots, since, state);
  assert.deepEqual(state.reads, { "prime:principle-sequence-verifiable-units": "2026-10-28T20:36:56.128Z", "prime:arena": "2026-10-28T21:00:00.000Z" });
  assert.equal(state.host, 2);
  state.reads = {};
  hostReads(index, tracked, roots, since, state);
  assert.deepEqual(state.reads, {});
});

test("a pi-host index that cannot be read is a no-data item, and the Prime reads still count", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-missing-"));
  mkdirSync(join(dir, "arena"));
  writeFileSync(join(dir, "arena", "SKILL.md"), "---\nname: arena\ndescription: The arena skill.\n---\n");
  const output = await measureHarness({ roots: [{ name: "prime", dir, transcripts: true }], views: async () => [], dataDir: mkdtempSync(join(tmpdir(), "host-data-")),
    now: Date.parse("2026-12-02T19:30:00Z"), cache: async () => ({ metrics: {}, flagged: [] }), history: async () => ({ owner: [], refines: [] }), commitTime: async () => undefined,
    harnessFixes: new Map(), transcripts: async () => [], hostIndex: join(dir, "no-index.sqlite"), added: async () => Date.parse("2026-10-01T00:00:00Z"), smoke: { python: "python3" } });
  assert.equal(output.flagged!.filter(slice => slice.kind === "unread_14d_host").length, 1);
  assert.equal(output.metrics.unread_14d, 1);
});
