/**
 * GET /api/skills and GET /api/skills/inventory answer from bytes kept until the skills DB or the scan changes, with an ETag, and a
 * request that names it gets 304 with no body. On 11-23 the view was 3.4 MB as JSON and 252 KB as brotli, every open of the Skills page
 * downloaded it again at the owner's 200 ms round trip (p50 1,094 ms, p90 1,471 ms in the p155 rig), and 154 of 604 reads held the event
 * loop 100 to 400 ms to build and compress it (~/work/p155-sweep/fix-skills/notes.md). The serving process builds the view in a worker.
 * A read with `?since=` gets only the skills that changed since the version it holds: after the p155 walk's scans the whole view took
 * 1,189 ms to come down again (full2-1119bea), and a scan changed 35 of 609 skills.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { brotliDecompressSync } from "node:zlib";
import { KeptJson, listedEntries, sendKeptJson, warmKeptJson } from "../../server/compress.ts";
import { listedView, SkillsDb } from "../../server/skills-db.ts";
import { applyListed, type ListedAnswer } from "../../web/src/lib/api/shared/listed.ts";
import { HIDDEN_NO_FOLDER, THREAD_KINDS, fromWire, toWire, usefulOf, withText, type SkillEntry, type SkillsView, type SkillText, type ThreadKind, type WireView } from "../../web/src/lib/api/shared/skills.ts";
import { start, until, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start();
  // The fixture's first scan starts at once and its end changes the view's scan state, and so every ETag and version. Its inventory reaches
  // the DB while the scanner still runs, so a wait on the counts alone let the scan end between two reads of a test (4.8 s at a box load
  // of 150 on 11-23, ~/work/chat-specs-red/specs-red-srv-skills-kept-answer/notes.md).
  await until(() => s.get<SkillsView>("/api/skills"), view => view.counts.skills > 0 && view.scan.endedAt !== null && !view.scan.running);
});
after(async () => {
  await s.close();
});

interface Raw { status: number; headers: Record<string, string | string[] | undefined>; bytes: Buffer }

function raw(path: string, headers: Record<string, string> = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = request(s.base + path, { headers: { "accept-encoding": "br", ...headers } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, bytes: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

const decode = (answer: Raw): Buffer => (answer.headers["content-encoding"] === "br" ? brotliDecompressSync(answer.bytes) : answer.bytes);

/** The view as the page has it: no layout reads a copy's hash or mtime, so the `?since=` form leaves them out (shared/skills.ts `toWire`). */
const onPage = (view: SkillsView): SkillsView => ({ ...view, skills: view.skills.map(s => ({ ...s, copies: s.copies.map(c => ({ ...c, hash: null, mtime: null })) })) });

/**
 * A skill row with the fields every row of the real view carries and `fromWire` reads for `useful`: its installs, verdicts and use. The wire
 * leaves `useful` out and `fromWire` works it out again from those.
 */
function skillRow(id: string, description: string, copies: unknown[]): SkillEntry {
  const skill = { id, description, copies, installs: [], verdicts: [], use: { nameUses: 0 }, sees: [] } as unknown as SkillEntry;
  return { ...skill, useful: usefulOf(skill) };
}

/** The descriptions GET /api/skills/text sends, by skill id. */
async function texts(): Promise<Map<string, string>> {
  const held = applyListed<{ skills: SkillText[] }>(null, await s.get<ListedAnswer>("/api/skills/text?since="), ["skills"])!;
  return new Map(held.value.skills.map(t => [t.id, t.description]));
}

for (const path of ["/api/skills", "/api/skills/inventory"]) {
  test(`${path} answers 304 with no body to the ETag of its last answer`, async () => {
    const first = await raw(path);
    assert.equal(first.status, 200);
    assert.equal(first.headers["cache-control"], "no-cache");
    const etag = first.headers.etag as string;
    assert.match(etag, first.headers["content-encoding"] === "br" ? /^"[\w-]+-br"$/ : /^"[\w-]+"$/);
    const body = JSON.parse(decode(first).toString()) as { scan: { running: boolean } };
    assert.equal(typeof body.scan.running, "boolean");
    const again = await raw(path, { "if-none-match": etag });
    assert.equal(again.status, 304);
    assert.equal(again.bytes.length, 0);
    assert.equal(again.headers.etag, etag);
    assert.equal((await raw(path, { "if-none-match": '"other"' })).status, 200);
  });
}

test("a change to the skills DB answers the old ETag with the new view, and ?since= with only the skill that changed", async () => {
  const first = await raw("/api/skills");
  const view = JSON.parse(decode(first).toString()) as SkillsView;
  const held = applyListed<WireView>(null, await s.get<ListedAnswer>("/api/skills?since="), ["skills"])!;
  assert.deepEqual(withText(fromWire(held.value), await texts()), onPage(view), "a read with an empty since and the texts make the whole view");
  assert.deepEqual(await s.get<ListedAnswer>(`/api/skills?since=${held.tag}`), { tag: held.tag, same: true });
  const skill = view.skills.find(entry => entry.owner.kind !== "agent") ?? view.skills[0]!;
  const changed = await s.send("POST", "/api/skills/own", { skillId: skill.id, owner: "ag_agent-factory" });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const after = await raw("/api/skills", { "if-none-match": first.headers.etag as string });
  assert.equal(after.status, 200);
  assert.notEqual(after.headers.etag, first.headers.etag);
  const now = JSON.parse(decode(after).toString()) as SkillsView;
  assert.deepEqual(now.skills.find(entry => entry.id === skill.id)?.owner, { kind: "agent", id: "ag_agent-factory" });
  const delta = await s.get<ListedAnswer & { entries: { id: string }[]; removed: string[] }>(`/api/skills?since=${held.tag}`);
  assert.deepEqual(delta.entries.map(entry => entry.id), [skill.id]);
  assert.deepEqual(delta.removed, []);
  assert.equal("order" in delta, false);
  assert.deepEqual(withText(fromWire(applyListed(held, delta, ["skills"])!.value), await texts()), onPage(now), "the changes on the held view make the new view");
  assert.equal("full" in await s.get<ListedAnswer>("/api/skills?since=unknown"), true, "a version the server does not know gets the whole view");
});

test("/api/skills/inventory?since= puts the rows back under inventory", async () => {
  const plain = JSON.parse(decode(await raw("/api/skills/inventory")).toString()) as unknown;
  const held = applyListed(null, await s.get<ListedAnswer>("/api/skills/inventory?since="), ["inventory", "skills"])!;
  assert.deepEqual(held.value, plain);
  assert.deepEqual(await s.get<ListedAnswer>(`/api/skills/inventory?since=${held.tag}`), { tag: held.tag, same: true });
});

test("a copy's checkout goes apart by box and root, and one that differs from its key's stays whole", () => {
  const checkout = { root: "/r", branch: "main", headAt: "2026-11-23T00:00:00Z", stale: false };
  const copy = (name: string, over: object = {}) =>
    ({ id: `m:/r/${name}`, box: "m", path: `/r/${name}`, realPath: `/r/${name}`, hash: null, mtime: null, checkout, ...over }) as unknown as SkillsView["unowned"][number];
  const view = { generatedAt: null, skills: [skillRow("s", "", [copy("a"), copy("b", { checkout: { ...checkout, stale: true } }), copy("c", { checkout: null })])] } as unknown as Omit<SkillsView, "scan">;
  const wire = toWire(view);
  assert.deepEqual(wire.checkouts, { "m:/r": checkout });
  assert.deepEqual(wire.skills[0]!.copies.map(c => c.checkout), ["m:/r", { ...checkout, stale: true }, null]);
  assert.deepEqual(fromWire(wire as unknown as WireView), view);
});

test("the wire leaves out what the page rebuilds or never shows, and the texts put the descriptions back", () => {
  const copy = { id: "m:/a/s", box: "m", path: "/a/s", realPath: "/b/s", hash: "h", mtime: "2026-11-23T00:00:00Z", link: "/b/s", checkout: null };
  const view = { generatedAt: null, skills: [skillRow("s", "Does s.", [copy, { ...copy, id: "m:/b/s", path: "/b/s", link: null }])] } as unknown as Omit<SkillsView, "scan">;
  const sent = toWire(view).skills[0]!;
  assert.equal("description" in sent, false);
  assert.equal("useful" in sent, false);
  assert.deepEqual(sent.copies.map(c => Object.keys(c).filter(k => ["id", "hash", "mtime", "realPath"].includes(k))), [["realPath"], []]);
  const back = withText(fromWire(toWire(view) as unknown as WireView), new Map([["s", "Does s."]]));
  assert.deepEqual(back, onPage(view as SkillsView));
});

/**
 * The page keeps the view it read, 1.9 MB in IndexedDB on 11-30, and most rows of `sees` say the same of a kind: 4,587 of 5,313 rows,
 * 355 KB of the view's 1.56 MB (~/work/p466-mac-memory/p466-fix-kept-answers/audit/skills-view.md). If this fails, `toWire` in
 * web/src/lib/api/shared/skills.ts sends those rows whole again, or `fromWire` no longer gives the layouts the rows the server built.
 */
test("the wire names a kind that sees a skill in no folder once, and the page gets every row back in the server's order", () => {
  const hidden = (kind: ThreadKind) => ({ kind, how: "hidden" as const, why: HIDDEN_NO_FOLDER });
  const sees = (shown: Partial<Record<ThreadKind, SkillEntry["sees"][number]>>) => THREAD_KINDS.map(kind => shown[kind] ?? hidden(kind));
  const rows = [
    { ...skillRow("none", "", []), sees: sees({}) },
    { ...skillRow("some", "", []), sees: sees({ "sw-work": { kind: "sw-work", how: "listed", copyId: "m:/a/some" }, claude: { kind: "claude", how: "hidden", why: "its Claude Code plugin is off" }, codex: { kind: "codex", how: "cwd", repo: "r", copyId: "m:/r/some" } }) },
    { ...skillRow("all", "", []), sees: THREAD_KINDS.map(kind => ({ kind, how: "listed" as const, copyId: "m:/a/all" })) },
  ];
  const view = { generatedAt: null, skills: rows } as unknown as Omit<SkillsView, "scan">;
  const wire = toWire(view);
  assert.deepEqual(wire.skills.map(skill => [skill.sees.length, skill.hid?.length]), [[0, THREAD_KINDS.length], [3, THREAD_KINDS.length - 3], [THREAD_KINDS.length, undefined]]);
  assert.equal(JSON.stringify(wire).includes(HIDDEN_NO_FOLDER), false, "no row of the wire repeats the reason");
  const whole = JSON.stringify(rows.map(row => row.sees)).length, sent = JSON.stringify(wire.skills.map(skill => [skill.sees, skill.hid])).length;
  assert.ok(sent * 2 < whole, `the three skills' rows are ${sent} bytes on the wire and ${whole} whole`);
  assert.deepEqual(fromWire(wire as unknown as WireView).skills.map(skill => skill.sees), rows.map(row => row.sees));
  // A view an older server sent, each row whole, comes back as it is.
  const old = { ...wire, skills: wire.skills.map(({ hid: _hid, ...skill }, at) => ({ ...skill, sees: rows[at]!.sees })) };
  assert.deepEqual(fromWire(old as unknown as WireView).skills.map(skill => skill.sees), rows.map(row => row.sees));
});

test("the changes since a version carry new rows, gone rows and the new order", () => {
  const held = { tag: "a", value: { n: 1, list: [{ id: "x", v: 1 }, { id: "y", v: 1 }, { id: "z", v: 1 }] } };
  const next = applyListed(held, { tag: "b", rest: { n: 2 }, entries: [{ id: "w", v: 1 }, { id: "y", v: 2 }] as unknown as { id: string }[], removed: ["x"], order: ["w", "z", "y"] }, ["list"]);
  assert.deepEqual(next, { tag: "b", value: { n: 2, list: [{ id: "w", v: 1 }, { id: "z", v: 1 }, { id: "y", v: 2 }] } });
  assert.equal(applyListed(null, { tag: "b", rest: {}, entries: [], removed: [] }, ["list"]), null, "changes need the version they apply to");
  assert.equal(applyListed(held, { tag: "c", same: true }, ["list"]), null, "same for another version reads again");
});

test("an answer made ahead is sent from its kept bytes, with no second make or compress", async () => {
  let makes = 0;
  const rows = Array.from({ length: 50 }, (_, i) => ({ id: `r${i}`, text: "x".repeat(100) }));
  const answer = (since: string | null) => new KeptJson("warm-test", [rows], () => {
    makes++;
    return { json: JSON.stringify({ rows }), rest: "{}", entries: listedEntries(rows) };
  }, since);
  await warmKeptJson(answer(""), "br");
  let sent: { head: Record<string, unknown>; body: Buffer } | undefined;
  const res = {
    req: { headers: { "accept-encoding": "br" } },
    writeHead: (_status: number, head: Record<string, unknown>) => void (sent = { head, body: Buffer.alloc(0) }),
    end: (body: Buffer) => void (sent!.body = body),
  } as unknown as Parameters<typeof sendKeptJson>[0];
  await sendKeptJson(res, {}, answer(""));
  assert.equal(makes, 1);
  assert.equal(sent?.head["content-encoding"], "br");
  assert.deepEqual(applyListed(null, JSON.parse(brotliDecompressSync(sent!.body).toString()) as ListedAnswer, ["rows"])?.value, { rows });
});

test("a view built in a worker thread is the inline view, and a change builds it again", async t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-view-worker-"));
  const config = { file: join(dir, "chat.sqlite"), box: "us-metal02", home: "/home/x", piHostPrompt: null };
  const db = new SkillsDb(config, { run: async () => [], undo: async () => [] });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const copy = (path: string) => ({ box: "mac", path, realPath: path, linkTarget: null, exists: true, name: "deploy-notes", source: "user-dir", root: "/Users/o/.claude/skills", runtimes: ["claude"], hash: "h1", text: "x" });
  db.ingest({ generatedAt: "2026-11-23T00:00:00Z", finished: true, boxes: [{ box: "mac", scannedAt: "2026-11-23T00:00:00Z", ok: true }], copies: [copy("/Users/o/.claude/skills/deploy-notes")], usage: {} });
  db.viewsOffThread = true;
  const built = await db.viewListed();
  assert.deepEqual(built, listedView(db.viewWithoutScan()));
  assert.equal(await db.viewListed(), built, "an unchanged DB answers the same texts");
  db.ingest({ generatedAt: "2026-11-23T01:00:00Z", finished: true, boxes: [{ box: "mac", scannedAt: "2026-11-23T01:00:00Z", ok: true }], copies: [copy("/Users/o/.claude/skills/deploy-notes"), copy("/Users/o/.claude/skills/other")], usage: {} });
  const next = await db.viewListed();
  assert.notEqual(next, built);
  assert.deepEqual(next, listedView(db.viewWithoutScan()));
});
