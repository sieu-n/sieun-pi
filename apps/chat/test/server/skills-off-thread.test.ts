/**
 * A large skills inventory is parsed in a worker thread and reaches the server a chunk of rows at a time, the skills DB's ingest reads
 * the file itself, and a read that comes while a new parse runs answers from the last one (server/skills.ts `parseOffThread`,
 * `skillsOffThread`). Until 11-29 the server parsed the live 30.5 MB inventory on its loop after each scan (89 to 133 ms) and copied the
 * parsed list to the ingest's worker (129 ms), and its lines read 216 to 268 ms late behind that.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/skills-off-thread.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SkillsDb } from "../../server/skills-db.ts";
import { Skills, skillsOffThread } from "../../server/skills.ts";

const dir = mkdtempSync(join(tmpdir(), "skills-off-thread-"));
const usual = { ...skillsOffThread };
test.after(() => {
  Object.assign(skillsOffThread, usual);
  rmSync(dir, { recursive: true, force: true });
});

/** An inventory of `count` skills, half of them on another box with their SKILL.md carried, and a `copies` list only the ingest reads. */
function inventoryOf(count: number, mark: string): Record<string, unknown> {
  const skills = Array.from({ length: count }, (_, n) => ({
    id: `${n % 2 ? "mac" : "box1"}:/skills/s${n}`, name: `s${n}`, kind: "ours", box: n % 2 ? "mac" : "box1", path: `/skills/s${n}/SKILL.md`, dir: `/skills/s${n}`,
    description: `skill ${n} ${mark}`, uses: [{ at: "2026-11-28T00:00:00Z" }], uses30d: n, useful: { verdict: null }, duplicateOf: [],
    ...(n % 2 ? { text: `# s${n} ${mark}\n${"한 줄 of text\n".repeat(40)}` } : {}),
  }));
  return { generatedAt: `2026-11-29T00:00:0${mark.length}Z`, finished: true, definition: "what a skill is", boxes: [{ box: "box1", scannedAt: "2026-11-29T00:00:00Z", ok: true }], skills, copies: skills.map(s => ({ ...s })) };
}

type Hooked = { json: number; files: string[] };
function hooked(skills: Skills): Hooked {
  const seen: Hooked = { json: 0, files: [] };
  skills.attach({ ingest: () => { seen.json += 1; }, ingestFile: (file, stamp) => { seen.files.push(`${file}@${stamp}`); }, overlay: rows => rows, lastAttempt: () => Date.now() }, false);
  return seen;
}

test("a large inventory is parsed off the thread, gives what a parse on the thread gives, and its ingest gets the file", async () => {
  const file = join(dir, "inventory.json");
  writeFileSync(file, JSON.stringify(inventoryOf(240, "a")));

  // The parse on the thread, as every small inventory gets.
  skillsOffThread.bytes = Infinity;
  const inline = new Skills({ inventory: file, scanner: null }, "box1");
  const inlineSeen = hooked(inline);
  const [report, raw, doc] = [await inline.report(), await inline.rawRows(), await inline.doc("mac:/skills/s3")];
  assert.equal(report.inventory?.skills.length, 240);
  assert.deepEqual([inlineSeen.json > 0, inlineSeen.files], [true, []]);

  // The same file as a large one: a worker parses it.
  skillsOffThread.bytes = 0;
  const off = new Skills({ inventory: file, scanner: null }, "box1");
  const offSeen = hooked(off);
  assert.deepEqual(await off.report(), report);
  assert.deepEqual(await off.rawRows(), raw);
  assert.deepEqual(await off.doc("mac:/skills/s3"), doc);
  assert.match(doc.text ?? "", /^# s3 a\n한 줄/);
  assert.equal(offSeen.json, 0, "no parsed inventory went to the ingest");
  assert.equal(new Set(offSeen.files).size, 1, `the ingest got the file once per stamp: ${offSeen.files.join(", ")}`);
  assert.match(offSeen.files[0]!, /inventory\.json@\d/);
});

test("the server's thread parses the rows a chunk at a time with a turn of the loop between chunks", async () => {
  const file = join(dir, "turns.json");
  writeFileSync(file, JSON.stringify(inventoryOf(400, "t")));
  skillsOffThread.bytes = 0;
  skillsOffThread.sliceMs = 0;
  const skills = new Skills({ inventory: file, scanner: null }, "box1");
  await skills.report();
  // A second parse, counted from its start: 400 rows are 16 chunks of 25.
  writeFileSync(file, JSON.stringify(inventoryOf(400, "tt")));
  utimesSync(file, new Date(), new Date(Date.now() + 5_000));
  let turns = 0, going = true;
  const count = () => { turns += 1; if (going) setImmediate(count); };
  setImmediate(count);
  const fresh = await (skills as unknown as { read: (fresh: boolean) => Promise<{ inventory: { skills: { description: string }[] } | null }> }).read(true);
  going = false;
  assert.equal(fresh.inventory?.skills[0]?.description, "skill 0 tt");
  assert.ok(turns >= 16, `the loop took ${turns} turns in the parse`);
});

test("a read during a new parse of a large inventory answers from the last parse, and the end of the parse brings the new rows", async () => {
  const file = join(dir, "behind.json");
  writeFileSync(file, JSON.stringify(inventoryOf(60, "old")));
  skillsOffThread.bytes = 0;
  const skills = new Skills({ inventory: file, scanner: null }, "box1");
  assert.equal((await skills.report()).inventory?.skills[0]?.description, "skill 0 old");
  writeFileSync(file, JSON.stringify(inventoryOf(60, "newer")));
  utimesSync(file, new Date(), new Date(Date.now() + 5_000));
  // The first read after the change starts the parse and answers at once, and so does one that comes while it runs.
  const during = await Promise.all([skills.report(), skills.report()]);
  assert.deepEqual(during.map(r => r.inventory?.skills[0]?.description), ["skill 0 old", "skill 0 old"]);
  // What the end of a scan waits for: the new parse.
  const fresh = await (skills as unknown as { read: (fresh: boolean) => Promise<{ inventory: { skills: { description: string }[] } | null }> }).read(true);
  assert.equal(fresh.inventory?.skills[0]?.description, "skill 0 newer");
  assert.equal((await skills.report()).inventory?.skills[0]?.description, "skill 0 newer");
  assert.equal((await skills.doc("mac:/skills/s1")).text?.startsWith("# s1 newer\n"), true);
});

test("a large file that is no JSON, holds no skills list or is gone reads as a small one does", async () => {
  const file = join(dir, "odd.json");
  const both = async (): Promise<[unknown, unknown]> => {
    skillsOffThread.bytes = Infinity;
    const inline = await new Skills({ inventory: file, scanner: null }, "box1").report();
    skillsOffThread.bytes = 0;
    return [await new Skills({ inventory: file, scanner: null }, "box1").report(), inline];
  };
  writeFileSync(file, "{ not json");
  let [off, inline] = await both();
  assert.match((off as { readError: string }).readError, /is not JSON/);
  assert.equal((off as { inventory: unknown }).inventory, null);
  assert.equal((inline as { inventory: unknown }).inventory, null);
  writeFileSync(file, JSON.stringify({ generatedAt: "x", skills: "none" }));
  [off, inline] = await both();
  assert.deepEqual(off, inline);
  rmSync(file);
  [off, inline] = await both();
  assert.deepEqual(off, inline);
});

test("the skills DB's ingest of the inventory file in its worker stores what an ingest of the parsed inventory stores", async () => {
  const copy = (path: string) => ({ box: "mac", path, realPath: path, linkTarget: null, exists: true, name: "deploy-notes", source: "user-dir", root: "/Users/o/.claude/skills", runtimes: ["claude"], hash: "h1", text: "x" });
  const inventory = { generatedAt: "2026-11-23T00:00:00Z", finished: true, boxes: [{ box: "mac", scannedAt: "2026-11-23T00:00:00Z", ok: true }], copies: [copy("/Users/o/.claude/skills/deploy-notes"), copy("/Users/o/.claude/skills/other")], usage: {} };
  const file = join(dir, "db-inventory.json");
  writeFileSync(file, JSON.stringify(inventory));
  const made = (name: string) => new SkillsDb({ file: join(dir, `${name}.sqlite`), box: "us-metal02", home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  const [inline, worker] = [made("inline"), made("worker")];
  try {
    const stored = inline.ingest(inventory);
    assert.deepEqual(await worker.ingestFileOffThread(file), stored);
    const rows = (db: SkillsDb) => db.viewWithoutScan().skills.map(skill => ({ ...skill, createdAt: "" }));
    assert.equal(rows(worker).length, rows(inline).length);
    assert.deepEqual(rows(worker).map(skill => [skill.name, skill.installs.length]), rows(inline).map(skill => [skill.name, skill.installs.length]));
    await assert.rejects(worker.ingestFileOffThread(join(dir, "no-such.json")), /ENOENT/);
  } finally {
    inline.close();
    worker.close();
  }
});
