/**
 * A new step of a running turn reaches a watching page as that step, not as the whole turn. A turn is one item that holds every step so
 * far, and until 12-01 each step sent it whole: a socket that watched the 82 working conversations of live :5184 got 6,571 KB of `items`
 * in 5 minutes, and one work thread's list came 72 times at up to 86 KB for 18 new steps of 6.6 KB
 * (~/work/p466-mac-memory/p466-turn-steps/live-before.txt). The page then wrote each whole item to IndexedDB.
 *
 * Here frontend bro's work thread runs turns on the fixture host. One socket asks for changes (`?items=delta`), as the page does, and
 * folds them with the page's own `LiveItems`; one does not ask, as a page loaded before this build, and gets whole lists. If the first
 * test fails on its byte count, a step sends more than itself again: look at what `itemsDelta` makes of the turn item
 * (web/src/lib/api/shared/item-delta.ts) and at `Threads.liveList` and `App.itemsChanged`.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/turn-steps.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import { LiveItems, type ItemsDelta } from "../../web/src/lib/api/shared/item-delta.ts";
import type { Item, LiveEvent } from "../../web/src/lib/api/types.ts";
import { start, until, type LiveClient, type Running } from "./helpers.ts";

const STEPS = 50;
const id = ids.frontend;
type Turn = Extract<Item, { kind: "turn" }>;

let s: Running;
let host: FixtureHost;

const thread = () => host.threadsById.get(id)!;
const emit = (events: unknown[]): void => host["emit"](thread(), { type: "events", conversation: 1, events } as never);
const chars = (value: unknown): number => JSON.stringify(value).length;
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/** The thread's live items as the server holds them now, numbered: what a whole `items` event would carry. */
const server = () => s.app.threads.liveItems(id)!;
const turnOf = (items: readonly Item[]): Turn => items.findLast((item): item is Turn => item.kind === "turn")!;

/** A page's side of one socket: the page's own `LiveItems`, and the items its stores would hold, each put in by id as it comes. */
class Folder {
  readonly held = new Map<string, Item>();
  rev = 0;
  asks = 0;
  wholes = 0;
  deltas: ItemsDelta[] = [];
  deltaChars = 0;
  wholeChars = 0;
  /** Each whole list by its number, as a socket that asked for no changes gets them. */
  readonly byRev = new Map<number, Item[]>();
  /** Runs after each change the page applied. */
  applied: (rev: number) => void = () => {};
  /** A change the socket brought that the page never sees, when it answers true. */
  drop: (change: ItemsDelta) => boolean = () => false;
  private at = 0;
  private readonly items = new LiveItems(conversation => {
    this.asks += 1;
    this.client.send({ type: "items", conversation });
  });

  constructor(readonly client: LiveClient) {}

  /** Reads the events the socket brought since the last call, in order, as live.svelte.ts reads them. */
  drain(): number {
    for (; this.at < this.client.events.length; this.at++) {
      const event: LiveEvent = this.client.events[this.at]!;
      if (event.type === "items" && event.conversation === id && event.rev !== undefined) {
        this.items.whole(id, event.rev, event.items);
        for (const item of event.items) this.held.set(item.id, item);
        this.rev = event.rev;
        this.wholes += 1;
        this.wholeChars += chars(event);
        this.byRev.set(event.rev, event.items);
      } else if (event.type === "items_delta" && event.conversation === id) {
        if (this.drop(event)) continue;
        this.deltas.push(event);
        this.deltaChars += chars(event);
        const held = this.rev;
        const changed = this.items.changed(id, event);
        if (!changed) continue;
        // A change is applied only to the list it names, so no step of the page's turn is ever out of place or missing in the middle.
        assert.equal(event.base, held, `the change to list ${event.rev} follows the list the page held`);
        for (const item of changed) this.held.set(item.id, item);
        this.rev = event.rev;
        this.applied(event.rev);
      }
    }
    return this.rev;
  }

  /** Waits until the page holds the list the server holds now. */
  async settled(): Promise<void> {
    await until(async () => this.drain() - server().rev, behind => behind === 0);
  }

  /** The items the page holds for the ids of `list`. */
  shows(list: readonly Item[]): (Item | undefined)[] {
    return list.map(item => this.held.get(item.id));
  }
}

async function watcher(query = "?items=delta"): Promise<Folder> {
  const client = await s.live(query);
  client.watch(id);
  await client.waitFor(e => e.type === "status" && e.conversation === id);
  return new Folder(client);
}

/** The owner's input and the run's start, as pi-host sends them. */
function begin(text: string): void {
  host.append(thread(), 1, { kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }] });
  host["setStatus"](thread(), "running");
  emit([{ type: "run_start", inputs: [] }]);
}

const usage = { input: 40, output: 8, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } };
function assistant(content: unknown[], stopReason: "toolUse" | "stop" | "error", errorMessage?: string) {
  return host.append(thread(), 1, { kind: "pi.assistant", model: [{ role: "assistant", content, provider: "anthropic", model: "claude-opus-5-5", usage, stopReason, ...(errorMessage ? { errorMessage } : {}), timestamp: Date.now() }] as never });
}

/** The answer and the run's end. */
function end(text: string): void {
  const answer = assistant([{ type: "text", text }], "stop");
  emit([{ type: "message_end", entry: answer }, { type: "run_end", inputs: [] }]);
  host["setStatus"](thread(), "idle");
}

before(async () => {
  s = await start();
  host = s.host as FixtureHost;
});
after(async () => {
  await s.close();
});

test(`a turn of ${STEPS} steps sends a watching page each step once, and the page folds them into the item a whole list holds`, async () => {
  const page = await watcher();
  const old = await watcher("");
  const from = { deltas: page.deltas.length, deltaChars: page.deltaChars, wholeChars: old.wholeChars, wholes: old.wholes };
  const sent = await s.send("POST", `/api/c/${id}/send`, { text: `run ${STEPS} tool steps on the relay`, requestId: `turn-steps-${Date.now()}` });
  assert.equal(sent.status, 200);
  await until(async () => turnOf(server().items), turn => turn !== undefined && !turn.live && turn.steps.length >= STEPS);
  await old.settled();
  // After each change the page applied, it holds what the whole list of that number holds.
  let compared = 0;
  page.applied = rev => {
    const whole = old.byRev.get(rev);
    if (!whole) return;
    assert.deepEqual(page.shows(whole), whole, `the page's items after the change to list ${rev}`);
    compared += 1;
  };
  await page.settled();
  const list = plain(server().items);
  const turn = turnOf(list);
  assert.equal(turn.steps.filter(step => step.kind === "tool").length, STEPS);
  assert.deepEqual(page.shows(list), list, "the page holds the turn as the server holds it at its end");
  assert.deepEqual(old.shows(list), list, "and so does a page that asked for no changes");
  assert.equal(page.asks, 0, "the page missed no change");
  assert.equal(page.wholes, 1, "the page got the list whole once, at its watch");

  const changes = page.deltas.length - from.deltas;
  const deltaChars = page.deltaChars - from.deltaChars;
  const wholeChars = old.wholeChars - from.wholeChars;
  const summary = `${STEPS} steps, a turn item of ${chars(turn)} characters with ${chars(turn.steps)} of steps: ${changes} changes of ${deltaChars} characters to the page that asked, ${old.wholes - from.wholes} whole lists of ${wholeChars} to the one that did not`;
  console.log(`turn steps: ${summary}`);
  assert.ok(compared >= STEPS, `the page's items were compared with a whole list after ${compared} changes`);
  // Each step lands as two changes, its call and its result, which sends the tool step again with its end, and a change names both
  // numbers and the turn's usage beside the step: on 12-01 the changes came to 2.4 times the turn item's characters, 53,736, and the
  // whole lists to 56 times, 1,264,403.
  assert.ok(deltaChars <= 3 * chars(turn), `the changes of a turn come to at most 3 times its item: ${summary}`);
  page.client.close();
  old.client.close();
});

test("a failed model call and its retry, a sent message, the turn's end and a watch that starts mid-turn all fold to the whole list", async () => {
  const page = await watcher();
  begin("check the relay once more");
  await page.settled();
  for (let step = 1; step <= 3; step++) host.toolStep(thread(), 1, step);
  await page.settled();
  assert.deepEqual(page.shows(server().items), plain(server().items));

  const late = await watcher();
  assert.equal(late.drain(), server().rev, "a watch that starts mid-turn answers the list whole with its number");
  assert.equal(turnOf([...late.held.values()]).steps.length, turnOf(server().items).steps.length);

  assistant([], "error", "The model call failed: overloaded (fixture).");
  for (const folder of [page, late]) await folder.settled();
  assert.equal(turnOf(server().items).error, "The model call failed: overloaded (fixture).");
  assert.deepEqual(late.shows(server().items), plain(server().items), "the failed call shows on the turn");

  // The retry: the next model call clears the error and sends a message, which is the turn's text from here on.
  const call = assistant([{ type: "toolCall", id: "call_send_1", name: "send_message", arguments: { text: "The relay answers again." } }], "toolUse");
  const result = host.append(thread(), 1, { kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "call_send_1", toolName: "send_message", content: [{ type: "text", text: "Sent." }], isError: false, timestamp: Date.now() }] });
  emit([{ type: "tool_execution_end", toolCallId: "call_send_1", toolName: "send_message", entry: result }]);
  assert.ok(call.id < result.id);
  for (const folder of [page, late]) await folder.settled();
  assert.equal(turnOf(server().items).error, undefined);
  assert.ok(page.deltas.some(change => change.deltas?.some(delta => delta.unset?.includes("error"))), "the retry came as a change that drops the error");
  for (const folder of [page, late]) assert.deepEqual(folder.shows(server().items), plain(server().items), "after the retry");

  host.toolStep(thread(), 1, 4);
  end("");
  for (const folder of [page, late]) await folder.settled();
  const list = plain(server().items);
  assert.equal(turnOf(list).live, false);
  assert.ok(turnOf(list).steps.every(step => step.kind !== "tool" || step.status === "done"));
  for (const folder of [page, late]) {
    assert.deepEqual(folder.shows(list), list, "at the turn's end");
    assert.equal(folder.asks, 0);
    assert.equal(folder.wholes, 1);
    folder.client.close();
  }
});

test("a page that missed one change asks for the list whole and then holds every step", async () => {
  const page = await watcher();
  begin("read the inbox of the box");
  await page.settled();
  let dropped = 0;
  page.drop = () => dropped === 0 && page.deltas.length === 2 && (dropped = 1) === 1;
  for (let step = 1; step <= 6; step++) host.toolStep(thread(), 1, step);
  await page.settled();
  assert.equal(dropped, 1, "one change never reached the page");
  assert.equal(page.asks, 1, "the next change did not follow the page's list, so the page asked for the list once");
  assert.equal(page.wholes, 2, "and got it whole, after the one its watch answered");
  assert.deepEqual(page.shows(server().items), plain(server().items), "the page holds every step");

  end("The inbox is empty.");
  await page.settled();
  assert.deepEqual(page.shows(server().items), plain(server().items));
  assert.equal(page.asks, 1);
  page.client.close();
});

test("a socket gets no list of a thread it does not watch, and a change that follows another list is refused", async () => {
  const stranger = await s.live("?items=delta");
  await stranger.waitFor(e => e.type === "hello");
  stranger.send({ type: "items", conversation: id });
  stranger.send({ type: "ping" });
  await stranger.waitFor(e => e.type === "pong");
  assert.ok(!stranger.events.some(e => e.type === "items"), "a socket that does not watch the thread gets no list");
  stranger.close();

  let asked = 0;
  const items = new LiveItems(() => (asked += 1));
  const note = (at: number, text: string): Item => ({ kind: "system", id: `e${at}`, at, text, avatars: [] });
  items.whole(id, 7, [note(1, "one")]);
  assert.equal(items.changed(id, { base: 6, rev: 8, deltas: [{ id: "e1", text: { text: [3, " more"] } }] }), undefined);
  assert.equal(asked, 1);
  // Until the whole list comes, the page applies nothing, a change that names the dropped list's number too.
  assert.equal(items.changed(id, { base: 7, rev: 8, items: [note(2, "two")], ids: ["e1", "e2"] }), undefined);
  assert.equal(asked, 1);
  // A change whose text or list does not start where the page's item ends is refused, and the page asks.
  items.whole(id, 9, [note(1, "one")]);
  assert.equal(items.changed(id, { base: 9, rev: 10, deltas: [{ id: "e1", text: { text: [5, " more"] } }] }), undefined);
  assert.equal(asked, 2);
  items.whole(id, 10, [note(1, "one")]);
  assert.deepEqual(items.changed(id, { base: 10, rev: 11, deltas: [{ id: "e1", text: { text: [3, " more"] } }] }), [note(1, "one more")]);
});
