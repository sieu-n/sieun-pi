/**
 * The skills DB refuses an inventory that is no whole scan (skills-model.ts `scanGaps`), keeps its last rows, and the platform agent's Area
 * review shows the refusal as a red item. On 12-06 at 00:08Z a scan that a test's server started in a job's environment read none of metal's
 * 22,744 Prime transcripts, and the live DB took it: 18 skills lost their use and 2 more read unused.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/skills-scan-refused.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { readRefusedScan, skillsScanReview } from "../../scripts/duties/area-review.ts";
import { SkillsDb, SkillsScanRefused } from "../../server/skills-db.ts";
import type { SkillScan } from "../../web/src/lib/api/shared/skills.ts";

const BOX = "us-metal02";
const IDLE: SkillScan = { running: false, startedAt: null, endedAt: null, error: null };
const copy = { box: BOX, path: "/home/x/.claude/skills/notes", realPath: "/home/x/.claude/skills/notes", linkTarget: null, exists: true, name: "notes", source: "user-dir", root: "/home/x/.claude/skills", runtimes: ["claude"], hash: "h1", text: "x" };
const use = (uses: number, at: string) => ({ notes: { uses30d: uses, sessions30d: uses, lastUse: at, byKind: { claude: { uses, sessions: uses } }, byPath: [] } });
/** metal's Prime transcript folder as the scan counted it: `unread` of its 22,744 files refused, as global-rules refused them on 12-06. */
const primeStore = (unread: number) => ({
  path: "/home/x/.prime/agent/{sessions,pi-sessions,session-artifacts}", kind: "prime", files: 22744, bytes: 18682503442, seconds: 510.13,
  ...(unread ? { unreadFiles: unread, firstError: "TranscriptRefused: global-rules refused reading /home/x/.prime/agent/sessions/01a153c2.jsonl" } : {}),
});
const ROOTS = ["/home/x/.prime/agent/skills", "/home/x/.claude/skills", "/home/x/Documents/Github"];
const inventory = (at: string, uses: number, unread: number, more: { finished?: boolean; roots?: string[]; coverage?: number } = {}) => ({
  generatedAt: at, coverage: more.coverage ?? 2, finished: more.finished ?? true, usageCounted: true, copies: [copy], usage: {}, usageByBox: { [BOX]: use(uses, at) },
  boxes: [
    { box: BOX, scannedAt: at, ok: true, error: null, roots: more.roots ?? ROOTS, usageStores: [primeStore(unread)] },
    { box: "mac", scannedAt: at, ok: false, error: "ssh exit 255: ssh: connect to host 100.66.173.18 port 22: Connection timed out", usageStores: [] },
  ],
});

test("an inventory whose scan read no Prime transcripts is refused and recorded, the DB keeps its use, and the next whole scan clears it", t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-scan-refused-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const uses = () => db.view(IDLE).skills.find(k => k.name === "notes")!.use.uses;
  assert.ok(db.ingest(inventory("2026-12-05T18:38:17Z", 40, 3)));
  assert.equal(uses(), 40, "a scan that missed 3 of 22,744 files is whole");

  assert.throws(() => db.ingest(inventory("2026-12-06T00:08:43Z", 0, 22744)), (error: unknown) =>
    error instanceof SkillsScanRefused && /left 100% of .* unread, 22,744 of 22,744 files, over the 10% a whole scan may leave \(TranscriptRefused/.test(error.message));
  assert.equal(uses(), 40, "the refused file changed no use count");
  assert.equal(db.ingestedAt(), "2026-12-05T18:38:17Z");
  const refused = db.refusedScan();
  assert.equal(refused?.generatedAt, "2026-12-06T00:08:43Z");
  assert.equal(db.lastAttempt(), Date.parse("2026-12-06T00:08:43Z"), "the schedule counts the refused scan as tried");

  const review = skillsScanReview("agent-factory", readRefusedScan(join(dir, "chat.sqlite")));
  assert.equal(review.metrics.skills_scans_refused, 1);
  assert.equal(review.lights[0]?.color, "red");
  assert.equal(review.flagged[0]?.kind, "skills_scan_refused");
  assert.match(review.flagged[0]!.excerpt, /2026-12-06T00:08:43Z.*22,744 of 22,744 files/);

  assert.ok(db.ingest(inventory("2026-12-06T01:00:00Z", 44, 0)));
  assert.equal(uses(), 44);
  assert.equal(db.refusedScan(), null);
  const after = skillsScanReview("agent-factory", readRefusedScan(join(dir, "chat.sqlite")));
  assert.deepEqual([after.metrics.skills_scans_refused, after.lights[0]?.color, after.flagged.length], [0, "green", 0]);
});

test("a file the scanner did not mark finished, or a scan that tried fewer roots at the same coverage, is refused; a raised coverage is taken", t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-scan-roots-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.ok(db.ingest(inventory("2026-12-06T01:00:00Z", 40, 0)));
  assert.throws(() => db.ingest(inventory("2026-12-06T02:00:00Z", 40, 0, { finished: false })), /did not mark the file finished/);
  assert.throws(() => db.ingest(inventory("2026-12-06T03:00:00Z", 40, 0, { roots: ROOTS.slice(0, 2) })), /tried 1 fewer of the 3 roots .* such as \/home\/x\/Documents\/Github/);
  assert.equal(db.ingestedAt(), "2026-12-06T01:00:00Z");
  assert.ok(db.ingest(inventory("2026-12-06T04:00:00Z", 40, 0, { roots: [...ROOTS, "/home/x/.codex/skills"] })), "a scan that tries more roots is taken");
  assert.ok(db.ingest(inventory("2026-12-06T05:00:00Z", 40, 0, { roots: ROOTS.slice(0, 2), coverage: 3 })), "a scanner that raised coverage may drop a root");
  assert.throws(() => db.ingest(inventory("2026-12-06T06:00:00Z", 40, 0, { roots: ROOTS.slice(0, 1), coverage: 3 })), /tried 1 fewer of the 2 roots/);
  assert.equal(db.refusedScan()?.generatedAt, "2026-12-06T06:00:00Z");
});

test("a chat.sqlite the review cannot read leaves the count out, so the light reads not measured with an item that says why", () => {
  const dir = mkdtempSync(join(tmpdir(), "skills-scan-refused-none-"));
  try {
    new DatabaseSync(join(dir, "chat.sqlite")).close();
    const review = skillsScanReview("agent-factory", readRefusedScan(join(dir, "chat.sqlite")));
    assert.equal(review.metrics.skills_scans_refused, undefined);
    assert.equal(review.lights[0]?.color, "amber");
    assert.equal(review.flagged[0]?.kind, "source_error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
