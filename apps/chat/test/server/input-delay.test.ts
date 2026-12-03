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
import { inputDelays, type InputDelay, type Pair } from "../../server/request-log.ts";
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
  assert.deepEqual(inputDelays({ input: [{ ...good, opens: [{ ms: 120.4, room: "channel", drew: "kept", after: 205.6 }] }] })[0]!.opens, [{ ms: 120, room: "channel", drew: "kept", after: 206 }], "an open keeps its old MessageChannel end");
  assert.equal(inputDelays({ input: [{ ...good, opens: [{ ms: 120, room: "channel", drew: "kept", after: 100 }] }] }).length, 0, "an old end before the open's end is wrong");
  for (const bad of [{ opens: "1" }, { opens: [{ ms: 5, room: "dm", drew: "kept", load: true }] }, { opens: [{ ms: 5, room: "dm", drew: "kept", files: 3 }] }, { opens: [{ ms: 5, room: "dm", drew: "kept", load: 1, files: 3 }] }, { opens: [{ ms: 5, room: "dm", drew: "kept", load: true, files: -3 }] }, { opens: [{ ms: -1, room: "dm", drew: "kept" }] }, { opens: [{ ms: 5, room: "lobby", drew: "kept" }] }, { opens: [{ ms: 5, room: "dm", drew: "cache" }] }, { opens: [{ ms: 5, room: "dm", drew: "kept", hid: "x" }] }])
    assert.deepEqual(inputDelays({ input: [{ ...good, ...bad }] }), [], JSON.stringify(bad));
  assert.deepEqual(inputDelays(null), []);
});

test("inputDelays keeps a minute's Event Timing parts and frame time rounded, still takes a line without them, and drops a minute with a bad part", () => {
  const good = minute("s.1", [24, 56], { form: "event", engine: "chromium", tauri: false });
  const keySplit = { keys: 2, none: 0, ms: [24, 56], wait: [1.4, 3], handlers: [2, 4.6], toFrame: [20, 49], types: { keydown: 1, keypress: 1 } };
  const ctlSplit = { keys: 5, none: 5, types: {} };
  const [line] = inputDelays({ input: [{ ...good, keySplit, cmdkSplit: keySplit, ctlSplit, frameMs: 16.7, afterOpen: { keys: 2, p90: 120.4 } }] });
  const rounded = { ...keySplit, wait: [1, 3], handlers: [2, 5] };
  assert.deepEqual([line!.keySplit, line!.cmdkSplit, line!.ctlSplit, line!.frameMs, line!.afterOpen], [rounded, rounded, ctlSplit, 17, { keys: 2, p90: 120 }]);
  const [old] = inputDelays({ input: [good] });
  assert.equal(["keySplit", "cmdkSplit", "ctlSplit", "frameMs", "afterOpen"].some(field => field in old!), false, "a line from before the parts has none of them");
  for (const bad of [{ keySplit: [] }, { keySplit: { ...keySplit, none: 3 } }, { keySplit: { ...keySplit, wait: [1] } }, { keySplit: { ...keySplit, paint: [1, 2] } }, { ctlSplit: { keys: 1, none: 0, types: { "key down": 1 } } }, { ctlSplit: { keys: 1, none: 0 } }, { cmdkSplit: { keys: 1, none: 2, types: {} } }, { frameMs: -1 }, { afterOpen: { keys: 1 } }, { afterOpen: 3 }])
    assert.deepEqual(inputDelays({ input: [{ ...good, ...bad }] }), [], JSON.stringify(bad));
});

test("inputDelays keeps a touch page's mark, so a phone load reads apart from a desktop Chrome load, and drops a bad one", () => {
  const good = minute("t.1", [40], { form: "event", engine: "chromium", tauri: false });
  const [phone] = inputDelays({ input: [{ ...good, touch: true }] });
  assert.equal(phone!.touch, true);
  const [desk] = inputDelays({ input: [good] });
  assert.equal("touch" in desk!, false);
  assert.deepEqual(inputDelays({ input: [{ ...good, touch: "yes" }] }), []);
  assert.deepEqual(inputDelays({ input: [{ ...good, touch: false }] }), []);
});

test("the speed duty prints his last minute's composer and control parts and frame time beside his typing delay", () => {
  const now = Date.UTC(2026, 11, 2, 1);
  const line = (at: number, extra: Partial<InputDelay>) => ({ at, src: "input", via: "tailnet", ...minute(`t.${at}`, [48, 56], { form: "event", engine: "chromium", tauri: false }), keys: 2, ...extra }) as InputDelay;
  const keySplit = { keys: 2, none: 0, ms: [48, 56], wait: [1, 2], handlers: [3, 5], toFrame: [44, 50], types: { keydown: 2 } } as KeySplitLine;
  const typing = typingDelay([line(now - 1000, { keySplit, cmdkSplit: { keys: 1, none: 0, ms: [40, 40], wait: [1, 1], handlers: [18, 18], toFrame: [21, 21], types: { input: 1 } }, ctlSplit: { keys: 4, none: 3, ms: [16, 16], wait: [0, 0], handlers: [1, 1], toFrame: [15, 15], types: { keydown: 1 } }, frameMs: 8, ageH: 0.07 }), line(now - 5000, {}), line(now - 9000, { keySplit: { ...keySplit, keys: 9 } })]);
  assert.equal(typing.split, "his last minute with Event Timing parts, 2026-12-02T00:59:59.000Z on a page 0.07 h old: the composer 2 keys, 0 with no entry of 16 ms or more, p50/p90 ms whole 48/56, wait 1/2, handlers 3/5, to frame 44/50 by longest entry type {\"keydown\":2}; the ⌘K box 1 keys, 0 with no entry of 16 ms or more, p50/p90 ms whole 40/40, wait 1/1, handlers 18/18, to frame 21/21 by longest entry type {\"input\":1}; the search field control 4 keys, 3 with no entry of 16 ms or more, p50/p90 ms whole 16/16, wait 0/0, handlers 1/1, to frame 15/15 by longest entry type {\"keydown\":1}; frame time 8 ms");
  assert.equal(typingDelay([line(now, {})]).split, undefined, "a line without parts prints none");
  assert.equal(typingDelay([line(now, { afterOpen: { keys: 3, p90: 180 } }), line(now - 1000, { afterOpen: { keys: 2, p90: 90 } })]).split, "5 of his keys came within 1 s after an open, their minutes' p90 up to 180 ms");
});

type KeySplitLine = NonNullable<InputDelay["keySplit"]>;

test("inputDelays keeps a minute's text keys rounded, plain and input method apart, and the speed duty prints them beside his typing delay", () => {
  const good = minute("x.1", [16, 24], { form: "event" });
  const textKeys = { plain: { keys: 40, ms: [14.6, 22], gap: [0.4, 1], late: 0, first: 0 }, ime: { keys: 30, ms: [18, 41.2], gap: [9, 30], late: 2, first: 30 } };
  const [line] = inputDelays({ input: [{ ...good, textKeys }] });
  assert.deepEqual(line!.textKeys, { plain: { keys: 40, ms: [15, 22], gap: [0, 1], late: 0, first: 0 }, ime: { keys: 30, ms: [18, 41], gap: [9, 30], late: 2, first: 30 } });
  assert.equal("textKeys" in inputDelays({ input: [good] })[0]!, false, "a line from before 12-02 has none");
  for (const bad of [{ textKeys: {} }, { textKeys: [] }, { textKeys: { typed: textKeys.plain } }, { textKeys: { ime: { ...textKeys.ime, late: 31 } } }, { textKeys: { ime: { ...textKeys.ime, gap: [-1, 3] } } }, { textKeys: { plain: { ...textKeys.plain, ms: [1] } } }, { textKeys: { plain: { ...textKeys.plain, keys: 0 } } }])
    assert.deepEqual(inputDelays({ input: [{ ...good, ...bad }] }), [], JSON.stringify(bad));
  const now = Date.UTC(2026, 11, 2, 6);
  const at = (ms: number, text?: InputDelay["textKeys"]) => ({ at: now - ms, src: "input", via: "tailnet", ...good, id: `x.${ms}`, keys: 2, ...(text ? { textKeys: text } : {}) }) as InputDelay;
  const typing = typingDelay([at(1000, { ime: { keys: 10, ms: [20, 36], gap: [8, 20], late: 1, first: 10 } }), at(70_000, line!.textKeys), at(90_000)]);
  assert.equal(typing.text, "keydown to the frame after the text changed, with no threshold: plain 40 keys in 1 minutes, 0 with the input over 50 ms after the keydown, 0 with the text before the keydown, minute p50/p90 ms up to 15/22, last minute 15/22 with keydown to input 0/1; input method 40 keys in 2 minutes, 3 with the input over 50 ms after the keydown, 40 with the text before the keydown, minute p50/p90 ms up to 20/41, last minute 20/36 with keydown to input 8/20");
  assert.equal(typingDelay([at(1000)]).text, undefined, "a window with no text keys prints none");
  const marks = { keys: 10, ms: [20, 36] as Pair, gap: [8, 20] as Pair, late: 1, first: 10, k229: 9.6, later: 0 };
  assert.deepEqual(inputDelays({ input: [{ ...good, textKeys: { ime: marks } }] })[0]!.textKeys, { ime: { ...marks, ms: [20, 36], gap: [8, 20], k229: 10 } });
  for (const bad of [{ ...marks, k229: 11 }, { ...marks, later: -1 }, { ...marks, later: "0" }])
    assert.deepEqual(inputDelays({ input: [{ ...good, textKeys: { ime: bad } }] }), [], JSON.stringify(bad));
  assert.match(typingDelay([at(1000, { ime: { ...marks, k229: 10 } })]).text!, /input method 10 keys in 1 minutes, 1 with the input over 50 ms after the keydown, 10 with the text before the keydown, 10 with keyCode 229, 0 with the keydown stamped after the text,/);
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
