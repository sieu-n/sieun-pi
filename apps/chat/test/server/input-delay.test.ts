/**
 * The owner's typing and scrolling minutes (web input-delay.ts): POST /api/timings takes them as `input` into the request log with every
 * field checked, and the speed duty reads every key of his minutes as "his typing delay p90" (scripts/duties/api-speed.ts).
 */
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { apiSpeed, typingDelay } from "../../scripts/duties/api-speed.ts";
import { inputDelays, type InputDelay } from "../../server/request-log.ts";
import { start, until } from "./helpers.ts";

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "apps-chat-input-delay-"));
  dirs.push(dir);
  return dir;
};
after(() => dirs.forEach(dir => rmSync(dir, { recursive: true, force: true })));

const minute = (id: string, keyMs: number[], extra: Partial<InputDelay> = {}) => ({
  id, keyMs, frames: 0, slowFrames: 0, slowMs: 0, frameMax: 0, gaps: 0, gapMax: 0, ageH: 1.5, room: "channel", page: "visible", engine: "webkit", tauri: true, form: "raf", ...extra,
});

const inputLines = (dir: string): InputDelay[] =>
  existsSync(join(dir, "requests"))
    ? readdirSync(join(dir, "requests")).flatMap(name => readFileSync(join(dir, "requests", name), "utf8").split("\n").filter(line => line.includes('"src":"input"')).map(line => JSON.parse(line) as InputDelay))
    : [];

test("POST /api/timings writes each input minute once with its key p50, p90 and worst, and drops a minute with a bad field", async () => {
  const dataDir = tempDir();
  const chat = await start({ dataDir });
  try {
    const post = (input: unknown[]) => fetch(`${chat.base}/api/timings`, {
      method: "POST", headers: { "content-type": "application/json", "tailscale-user-login": "owner@example.com" }, body: JSON.stringify({ input }),
    }).then(response => response.json());
    const keys = [8, 12, 9, 40, 11, 10, 9, 70, 13, 10];
    assert.deepEqual(await post([minute("pg.1", keys, { frames: 120, slowFrames: 2, slowMs: 130, frameMax: 72 }), minute("pg.2", [5], { room: "lobby" as never }), { id: "pg.3" }]), { taken: 1, again: 0 });
    assert.deepEqual(await post([minute("pg.1", keys)]), { taken: 0, again: 1 }, "a minute posted again after a lost answer is stored once");
    const [line, ...rest] = await until(async () => inputLines(dataDir), got => got.length >= 1);
    assert.equal(rest.length, 0);
    const { at, ...fields } = line!;
    assert.ok(Math.abs(at - Date.now()) < 60_000);
    assert.deepEqual(fields, {
      src: "input", id: "pg.1", keys: 10, keyP50: 10, keyP90: 40, keyMax: 70, keyMs: keys, frames: 120, slowFrames: 2, slowMs: 130, frameMax: 72, gaps: 0, gapMax: 0,
      ageH: 1.5, room: "channel", page: "visible", engine: "webkit", tauri: true, form: "raf", via: "tailnet",
    });
  } finally {
    await chat.close();
  }
});

test("inputDelays keeps only minutes whose every field is right", () => {
  const good = minute("a.1", [3]);
  assert.equal(inputDelays({ input: [good] }).length, 1);
  for (const bad of [{ keyMs: [3, -1] }, { keyMs: [Number.NaN] }, { keyMs: "3" }, { frames: -1 }, { engine: "gecko" }, { form: "longtask" }, { tauri: "yes" }, { id: "a b" }, { page: "leaving" }])
    assert.deepEqual(inputDelays({ input: [{ ...good, ...bad }] }), [], JSON.stringify(bad));
  assert.deepEqual(inputDelays({ samples: [] }), []);
  const opens = [{ ms: 212.4, room: "dm", drew: "kept" }, { ms: 900, room: "thread", drew: "server", hid: 1200 }];
  assert.deepEqual(inputDelays({ input: [{ ...good, opens }] })[0]!.opens, [{ ms: 212, room: "dm", drew: "kept" }, { ms: 900, room: "thread", drew: "server", hid: 900 }], "hidden ms never pass the open's ms");
  assert.equal("opens" in inputDelays({ input: [{ ...good, opens: [] }] })[0]!, false, "a minute with no open leaves the field out");
  assert.deepEqual(inputDelays({ input: [{ ...good, opens: [{ ms: 1400.6, room: "channel", drew: "kept", load: true, files: 523000.4 }] }] })[0]!.opens, [{ ms: 1401, room: "channel", drew: "kept", load: true, files: 523000 }], "a page load keeps its load mark and its files");
  for (const bad of [{ opens: "1" }, { opens: [{ ms: 5, room: "dm", drew: "kept", load: true }] }, { opens: [{ ms: 5, room: "dm", drew: "kept", files: 3 }] }, { opens: [{ ms: 5, room: "dm", drew: "kept", load: 1, files: 3 }] }, { opens: [{ ms: 5, room: "dm", drew: "kept", load: true, files: -3 }] }, { opens: [{ ms: -1, room: "dm", drew: "kept" }] }, { opens: [{ ms: 5, room: "lobby", drew: "kept" }] }, { opens: [{ ms: 5, room: "dm", drew: "cache" }] }, { opens: [{ ms: 5, room: "dm", drew: "kept", hid: "x" }] }])
    assert.deepEqual(inputDelays({ input: [{ ...good, ...bad }] }), [], JSON.stringify(bad));
  assert.deepEqual(inputDelays(null), []);
});

test("his typing delay p90 counts every key of his minutes, so a busy minute weighs more than a slow short one; a walk's minute counts nowhere", () => {
  const dir = tempDir();
  mkdirSync(join(dir, "requests"));
  const now = Date.UTC(2026, 11, 1, 12);
  const line = (id: string, keyMs: number[], extra: Partial<InputDelay> = {}) => JSON.stringify({ at: now - 600_000, src: "input", via: "tailnet", ...minute(id, keyMs, extra), keys: keyMs.length });
  // 100 keys at 10 ms in one minute and 10 at 200 ms in the next: 110 keys, whose p90 is the 99th, 10 ms. The p90 of each line's p90 would read 200.
  writeFileSync(join(dir, "requests", "2026-12-01.jsonl"), `${[
    line("p.1", Array(100).fill(10), { frames: 300, slowFrames: 3 }),
    line("p.2", Array(10).fill(200), { form: "event", engine: "chromium", tauri: false, frames: 100, slowFrames: 1 }),
    line("p.2", Array(10).fill(900)),
    JSON.stringify({ at: now - 600_000, src: "input", via: "local", ...minute("w.1", Array(50).fill(400)) }),
    JSON.stringify({ at: now - 30 * 3600_000, src: "input", via: "tailnet", ...minute("old.1", Array(50).fill(400)) }),
    JSON.stringify({ at: now - 1000, src: "client", via: "tailnet", m: "GET", r: "/api/me", p: "/api/me", s: 200, ms: 4 }),
  ].join("\n")}\n{"torn`);
  const out = apiSpeed(dir, now, 24 * 3600_000);
  assert.equal(out.metrics.typing_p90_ms, 10);
  assert.equal(out.metrics.typing_keys, 110);
  assert.equal(out.metrics.scroll_slow_frames_per_min, 2, "4 slow frames over his 2 minutes of scrolling");
  assert.deepEqual(out.lights[3], { label: "his typing delay p90", value: "10 ms", target: "at most 50 ms", color: "green" });
  assert.equal(out.n, 1, "the input lines are no request lines");
  assert.match(out.metricSources.typing!, /110 keys in 2 minutes of the composer, by timing form \{"raf":100,"event":10\} and engine \{"webkit in the Mac app":100,"chromium":10\}, the worst 200 ms/);

  const slow = typingDelay([{ at: now, src: "input", via: "tailnet", ...minute("s.1", [...Array(8).fill(20), 90, 120]), keys: 10 } as InputDelay]);
  assert.equal(slow.p90, 90);
});
