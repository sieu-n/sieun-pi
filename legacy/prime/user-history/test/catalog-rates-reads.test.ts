// Guards the prod ClickHouse load of the Agents card's tok/s. Until 11-29 the chat read every chat's agents' rates every 2 s whether or not a
// page showed the card, each read a 60 s query and a 24 h one: 3,334 queries an hour, 19.9 GB read (query_log, 11-28 17:30 to 18:30 UTC).
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { SessionSummary } from "prime-agent";
import { Catalog, RATES_MS } from "../src/chat-catalog.ts";
import { ChatLabels } from "../src/chat-labels.ts";
import { ChatReadState } from "../src/chat-read-state.ts";
import { ThreadOrigins } from "../src/thread-origin.ts";
import { sessionRates, type Otel, type Row } from "../src/usage/otel.ts";

const MINUTE = 60_000;
const START = Date.parse("2026-11-29T05:00:00Z");

/** A prod otel that answers the 60 s window from `live` and the 24 h window from `day`, and logs each query's window in ms. */
function fakeOtel(live: () => Row[], day: () => Row[]): Otel & { spans: number[]; sql: string[] } {
  const spans: number[] = [];
  const sql: string[] = [];
  return {
    spans,
    sql,
    async rows(text) {
      sql.push(text);
      const [from, to] = [...text.matchAll(/toInt64\((\d+)\)/g)].map(match => Number(match[1]));
      const span = to! - from!;
      spans.push(span);
      return span === MINUTE ? live() : day();
    },
  };
}

async function catalogWithJob(t: TestContext): Promise<Catalog> {
  const reads = new ChatReadState("unused");
  t.mock.method(reads, "snapshot", async () => ({ baseline: 0, sessions: {} }));
  const labels = new ChatLabels("unused");
  t.mock.method(labels, "snapshot", async () => ({ tags: [], threads: {} }));
  const chats = { ids: async () => new Set(["chat"]), checkIns: async () => new Map(), links: async () => ({ children: [], board: null, roots: [], messages: [] }) };
  const catalog = new Catalog("unused", reads, labels, chats, new ThreadOrigins({ ids: async () => [] }));
  t.after(() => catalog.close());
  const rows = [
    { sessionId: "chat", activeSessionId: "a-chat", cwd: "/tmp", sessionName: "chat", messageCount: 3 },
    { sessionId: "job", activeSessionId: "a-job", parentSessionId: "chat", rlmChildId: "sub-1", runtimeKind: "subagent", rosterStatus: "running", cwd: "/tmp", sessionName: "job", messageCount: 3 },
  ] as SessionSummary[];
  let connected = false;
  t.mock.method(catalog.client, "reconnect", async () => { connected = true; });
  t.mock.method(catalog.client, "waitForHello", async () => ({ appVersion: "0.9.8" }));
  t.mock.method(catalog.client, "request", async (command: { type: string }) => command.type === "list" ? { success: true, data: { sessions: rows } } : { success: true, data: { jobs: [] } });
  Object.defineProperty(catalog.client as unknown as object, "isConnected", { get: () => connected });
  await catalog.refresh();
  return catalog;
}

/** One minute of projections, one every RATES_MS as frames go out while an agent works; each read lands before the next. Returns the job's last rate. */
async function minuteOfFrames(t: TestContext, catalog: Catalog) {
  let rate: unknown;
  for (let at = 0; at < MINUTE; at += RATES_MS) {
    t.mock.timers.tick(RATES_MS);
    const event = await catalog.event();
    for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
    rate = event.sessions.find(row => row.id === "chat")?.agents?.find(agent => agent.sessionId === "job")?.rate;
  }
  return rate;
}

test("prod otel gets no rate query while no page shows an Agents card, and at most 7 a minute while one does", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const catalog = await catalogWithJob(t);
  let live: Row[] = [];
  const otel = fakeOtel(() => live, () => [{ session: "job", value: 12.04 }]);
  const asked: string[][] = [];
  const read = sessionRates(otel);
  catalog.ratesSource = async ids => { asked.push([...ids]); return read(ids); };

  await minuteOfFrames(t, catalog);
  assert.equal(asked.length, 0, `no page shows a card, yet the chat read rates ${asked.length} times in a minute`);
  assert.equal(otel.spans.length, 0);

  const stop = catalog.wantRates("chat");
  assert.deepEqual(await minuteOfFrames(t, catalog), { tps: 12, live: false }, "an idle job shows its 24 h rate");
  assert.ok(otel.spans.length <= 7, `prod otel got ${otel.spans.length} rate queries in a minute with a card open`);
  assert.equal(otel.spans.filter(span => span !== MINUTE).length, 1, "the 24 h rate is read once and kept");
  assert.deepEqual(asked.at(-1), ["job"]);

  live = [{ session: "job", value: 41.26 }];
  otel.spans.length = 0;
  assert.deepEqual(await minuteOfFrames(t, catalog), { tps: 41.3, live: true }, "a working job shows its rate of the last minute");
  assert.ok(otel.spans.every(span => span === MINUTE) && otel.spans.length <= 6, `a working job's minute took ${otel.spans.length} queries`);

  stop();
  otel.spans.length = 0;
  await minuteOfFrames(t, catalog);
  assert.equal(otel.spans.length, 0, "a closed card stops the reads");
});

test("a kept 24 h rate is read again after a live minute, a gap in the live reads, or an hour", async () => {
  let live: Row[] = [];
  let day = 12.04;
  const otel = fakeOtel(() => live, () => [{ session: "job", value: day }]);
  const read = sessionRates(otel);
  const dayReads = () => otel.spans.filter(span => span !== MINUTE).length;
  let now = START;

  assert.deepEqual(await read(["job", "x; DROP"], now), { job: { tps: 12, live: false } });
  for (let step = 0; step < 6; step++) await read(["job"], now += 10_000);
  assert.equal(dayReads(), 1, "covered reads keep the 24 h rate");

  live = [{ session: "job", value: 41.26 }];
  assert.deepEqual(await read(["job"], now += 10_000), { job: { tps: 41.3, live: true } });
  live = [];
  day = 20;
  assert.deepEqual(await read(["job"], now += 10_000), { job: { tps: 20, live: false } }, "a job that worked gets its new 24 h rate");
  assert.equal(dayReads(), 2);

  day = 21;
  assert.deepEqual(await read(["job"], now += MINUTE), { job: { tps: 21, live: false } }, "a minute with no live read may hide a turn");
  assert.equal(dayReads(), 3);

  for (let step = 0; step < 360; step++) await read(["job"], now += 10_000);
  assert.equal(dayReads(), 4, "an hour later the 24 h rate is read again");
});

test("a kept 24 h rate ends when its first counter change leaves the window", async () => {
  const start = START;
  const otel = fakeOtel(() => [], () => [{ session: "job", value: 12.04, moves: start - 86_400_000 + 5 * MINUTE }]);
  const read = sessionRates(otel);
  let now = start;
  await read(["job"], now);
  for (let step = 0; step < 29; step++) await read(["job"], now += 10_000);
  assert.equal(otel.spans.filter(span => span !== MINUTE).length, 1, "kept for the first 4 min 50 s");
  await read(["job"], now += 10_000);
  assert.equal(otel.spans.filter(span => span !== MINUTE).length, 2, "read again at 5 min, when the step leaves the window");
  assert.match(otel.sql.at(-1)!, /minIf\(moves, moves > 0\)/);
  assert.doesNotMatch(otel.sql[0]!, /moves/, "the live minute asks no moves");
});
