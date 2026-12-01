/**
 * A sidebar change reaches a page as the rows that changed. Until 11-30 every change sent every open page the whole sidebar: a socket
 * that watched nothing on live :5184 got 35 `sidebar` events of 18 KB in one minute, 640 KB, and each differed from the one before in 1
 * to 4 rows (~/work/p466-mac-memory/sidebar-rows/measure.md). The page parsed each one and replaced its whole sidebar, on a Mac where the
 * page held 370 to 816 MB in its first hour.
 *
 * Here a page's socket (`?sidebar=rows`, as web/src/lib/api/live.svelte.ts asks) watches no room. The test puts each change it gets on
 * the sidebar its hello carried, with the function the page uses, and compares the result with `GET /api/sidebar` after a status flip, an
 * unread post, a read, a new room, a rename, an archive, a For you ask and a new layout. A second socket that does not ask for rows, as
 * a page loaded before 11-30, still gets each change whole. No change the server makes today needs the whole sidebar on a page that
 * asked for rows; `sidebarRows` answers null, and the server sends it whole, only for a sidebar it can not name the change of.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/sidebar-rows.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import type { DurableThread } from "../../server/host/types.ts";
import type { PageEventsReport } from "../../server/page-events.ts";
import { noSidebarChange, sidebarAfter, sidebarRows, type SidebarRows } from "../../web/src/lib/api/shared/sidebar-rows.ts";
import type { ConversationSummary, LiveEvent, Room, SavedLayout, Sidebar } from "../../web/src/lib/api/types.ts";
import { start, until, type LiveClient, type Running } from "./helpers.ts";

/** How often the status flips in the size test. */
const FLIPS = 12;
/**
 * The most text a status flip may send a page, as a multiple of the changed row's own JSON: the event adds its type and the `rows` key,
 * 31 characters. The whole sidebar of the fixture is 16 rows.
 */
const ROW_TIMES = 2;

type RowsEvent = Extract<LiveEvent, { type: "sidebar_rows" }>;

let s: Running;
let host: FixtureHost;
/** A page's socket, which asked for rows. */
let page: LiveClient;
/** A socket that asked for nothing, as a page built before the rows event. */
let old: LiveClient;
/** The sidebar the page holds: its hello's, with each event since put on it. */
let held: Sidebar;
/** How many of the page's events `held` has taken. */
let taken = 0;

const rowsOf = (sidebar: Sidebar): ConversationSummary[] => [...sidebar.solo, ...sidebar.channels, ...sidebar.dms];
const row = (sidebar: Sidebar, id: string): ConversationSummary | undefined => rowsOf(sidebar).find(r => r.id === id);
const served = (): Promise<Sidebar> => s.get<Sidebar>("/api/sidebar");
const report = (): Promise<PageEventsReport> => s.get<PageEventsReport>("/api/debug/events");
const chars = (events: readonly LiveEvent[]): number => events.reduce((sum, event) => sum + JSON.stringify(event).length, 0);

/** Puts the page's new events on `held`, as stores.svelte.ts does, and answers the ones about the sidebar. */
function take(): LiveEvent[] {
  const got: LiveEvent[] = [];
  for (const event of page.events.slice(taken)) {
    if (event.type === "hello" || event.type === "sidebar") held = event.sidebar;
    else if (event.type === "sidebar_rows") held = sidebarAfter(held, event);
    else continue;
    got.push(event);
  }
  taken = page.events.length;
  return got;
}

/**
 * Waits until the sidebar the page holds says `ok` and equals the one the server answers, then until the server has sent nothing more
 * for 400 ms, and answers the sidebar events that came. The server sends a change 150 ms after it (`sidebarSoon`).
 */
async function settled(what: string, ok: (sidebar: Sidebar) => boolean): Promise<LiveEvent[]> {
  const got: LiveEvent[] = [];
  await until(async () => {
    got.push(...take());
    return ok(held) && JSON.stringify(held) === JSON.stringify(await served());
  }, done => done).catch(() => undefined);
  let sent = -1;
  await until(async () => {
    await new Promise(resolve => setTimeout(resolve, 400));
    const before = sent;
    sent = (await report()).total.events;
    return sent === before;
  }, quiet => quiet);
  got.push(...take());
  assert.ok(ok(held), `${what}: the page's sidebar shows it`);
  assert.deepEqual(held, await served(), `${what}: the page's sidebar is the one GET /api/sidebar answers`);
  return got;
}

const thread = (id: string) => host.threadsById.get(id)!;
/** What pi-host does when a thread starts or ends a turn; the chat server reads it at its next thread list read. */
async function setStatus(id: string, status: DurableThread["status"]): Promise<void> {
  host["setStatus"](thread(id), status);
  await s.app.threads.poll();
}

before(async () => {
  s = await start();
  host = s.host as FixtureHost;
  page = await s.live("?sidebar=rows");
  old = await s.live();
  const hello = await page.waitFor((event): event is Extract<LiveEvent, { type: "hello" }> => event.type === "hello");
  await old.waitFor(event => event.type === "hello");
  held = hello.sidebar;
  await settled("after the start", () => true);
});
after(async () => {
  page.close();
  old.close();
  await s.close();
});

test("the rows between two sidebars, put on the first, make the second", () => {
  const base = structuredClone(held);
  const cases: Record<string, (sidebar: Sidebar) => void> = {
    "a status flip": sidebar => {
      sidebar.dms[0]!.status = "working";
      sidebar.dms[0]!.working = [{ id: agents.vent, name: "Vent" }];
    },
    "an unread post": sidebar => {
      sidebar.dms.at(-1)!.unread += 1;
      sidebar.dms.at(-1)!.hasNew = true;
      sidebar.dms.at(-1)!.lastActivityAt += 1;
      sidebar.dms.unshift(sidebar.dms.pop()!);
    },
    "a new room": sidebar => void sidebar.channels.unshift({ ...sidebar.channels[0]!, id: "ch_new", name: "a-new-room" }),
    "a removed room": sidebar => void sidebar.solo.shift(),
    "a rename": sidebar => {
      sidebar.channels[0]!.name = "zz-last-by-name";
      sidebar.channels.push(sidebar.channels.shift()!);
    },
    "a reorder": sidebar => void sidebar.dms.reverse(),
    "a For you count": sidebar => void (sidebar.forYou += 1),
    "all of them at once": sidebar => {
      for (const [name, change] of Object.entries(cases)) if (name !== "all of them at once") change(sidebar);
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    const next = structuredClone(base);
    change(next);
    const rows = sidebarRows(base, next);
    assert.ok(rows && !noSidebarChange(rows), `${name}: rows say it`);
    const made = sidebarAfter(base, JSON.parse(JSON.stringify(rows)) as SidebarRows);
    assert.equal(JSON.stringify(made), JSON.stringify(next), name);
    if (name !== "all of them at once") assert.ok(JSON.stringify(rows).length < JSON.stringify(next).length / 2, `${name}: the rows are under half the sidebar`);
  }
  const same = sidebarRows(base, structuredClone(base));
  assert.ok(same && noSidebarChange(same), "two equal sidebars have no rows between them");
  const flipped = structuredClone(base);
  flipped.dms[0]!.status = "working";
  const kept = sidebarAfter(base, sidebarRows(base, flipped)!);
  assert.ok(kept.solo === base.solo && kept.channels === base.channels && kept.dms[1] === base.dms[1], "a list and a row the change leaves alone are the same objects");
  const layout: SavedLayout = { sections: [], placement: {}, collapsed: { starred: false, solo: false, channels: false, dms: false }, sort: { channels: "name", dms: "recent" }, order: {}, rev: 1 };
  const laid = { ...base, layout };
  assert.deepEqual(sidebarRows(base, laid), { layout }, "a new layout comes alone");
  assert.equal(JSON.stringify(sidebarAfter(base, { layout })), JSON.stringify(laid));
  assert.equal(sidebarRows(laid, base), null, "a layout that is gone has no rows form");
  assert.equal(sidebarRows(base, { ...base, later: 1 } as Sidebar), null, "a field a change has no name for has no rows form");
  assert.equal(sidebarRows(base, { ...base, dms: [...base.dms, base.dms[0]!] }), null, "a room listed twice has no rows form");
});

test("a status that flips sends a page the changed row, and the page's sidebar stays the server's", async () => {
  const room = "dm_frontend-bro";
  const from = { page: page.events.length, old: old.events.length, server: await report() };
  for (let flip = 0; flip < FLIPS; flip++) {
    const status = flip % 2 === 0 ? "working" : "idle";
    await setStatus(ids.frontend, status === "working" ? "running" : "idle");
    await settled(`flip ${flip} to ${status}`, sidebar => row(sidebar, room)?.status === status);
  }
  const events = page.events.slice(from.page).filter(event => event.type === "sidebar" || event.type === "sidebar_rows");
  const rows = events.filter((event): event is RowsEvent => event.type === "sidebar_rows");
  const rowChars = JSON.stringify(row(held, room)).length;
  const whole = JSON.stringify(held).length;
  const summary = `${events.length} sidebar events, ${chars(events)} characters for ${FLIPS} flips; the row is ${rowChars} characters and the whole sidebar ${whole}`;
  console.log(`sidebar rows: ${summary}`);
  assert.deepEqual(events.map(event => event.type).filter(type => type !== "sidebar_rows"), [], `a page that asked for rows gets no whole sidebar: ${summary}`);
  assert.ok(rows.length >= FLIPS, `each flip reached the page: ${summary}`);
  for (const event of rows) assert.deepEqual([event.rows?.map(r => r.id), event.order, event.forYou], [[room], undefined, undefined], "a flip names its one row, no order and no count");
  assert.ok(chars(rows) <= rows.length * ROW_TIMES * rowChars, `at most ${ROW_TIMES} times the changed row's text an event: ${summary}`);

  // The server's own count, which GET /api/debug/events answers on the live box, counts what a page that asked for rows got.
  const server = await report();
  const typed = (rep: PageEventsReport, type: string) => rep.byType.find(r => r.type === type) ?? { events: 0, kb: 0 };
  assert.equal(typed(server, "sidebar_rows").events - typed(from.server, "sidebar_rows").events, rows.length);
  assert.equal(typed(server, "sidebar").events, typed(from.server, "sidebar").events, "no whole sidebar counted");

  // A socket that did not ask gets each change whole, as before, and ends with the same sidebar.
  const wholes = old.events.slice(from.old).filter(event => event.type === "sidebar" || event.type === "sidebar_rows");
  assert.deepEqual([...new Set(wholes.map(event => event.type))], ["sidebar"]);
  assert.equal(wholes.length, rows.length);
  const last = wholes.at(-1);
  assert.deepEqual(last?.type === "sidebar" && last.sidebar, held);
  console.log(`sidebar rows: the socket that did not ask got ${chars(wholes)} characters for the same flips`);
});

test("an unread post, a read, a new room, a rename, an archive and a For you ask each reach the page as rows", async () => {
  const from = page.events.length;
  const dm = "dm_crawler-vp";
  assert.notEqual(held.dms[0]!.id, dm, "the DM starts below the top");
  const unread = row(held, dm)!.unread;

  const sent = await s.send("POST", `/api/c/${dm}/send`, { text: "What is the census at?", requestId: `rows-${Date.now().toString(36)}` });
  assert.equal(sent.status, 200);
  let got = await settled("an agent's answer", sidebar => (row(sidebar, dm)?.unread ?? 0) > unread && sidebar.dms[0]!.id === dm && row(sidebar, dm)?.status === "idle");
  assert.ok(got.some(event => event.type === "sidebar_rows" && event.order?.dms?.[0] === dm), "the DM moved to the top with the list's order");

  assert.equal((await s.send("POST", `/api/c/${dm}/read`, {})).status, 200);
  await settled("a read", sidebar => row(sidebar, dm)?.unread === 0 && row(sidebar, dm)?.hasNew === false);

  const made = await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "rows-new-room", members: [] });
  assert.equal(made.status, 200);
  const channel = made.body.id;
  got = await settled("a new room", sidebar => row(sidebar, channel)?.name === "rows-new-room");
  assert.ok(got.some(event => event.type === "sidebar_rows" && event.rows?.some(r => r.id === channel) && event.order?.channels?.includes(channel)), "the new room came as its row and its list's order");

  assert.equal((await s.send("PATCH", `/api/rooms/${channel}`, { name: "zz-rows-renamed" })).status, 200);
  await settled("a rename", sidebar => sidebar.channels.at(-1)?.id === channel && sidebar.channels.at(-1)?.name === "zz-rows-renamed");

  assert.equal((await s.send("PATCH", `/api/rooms/${channel}`, { archived: true })).status, 200);
  got = await settled("an archive", sidebar => row(sidebar, channel) === undefined);
  assert.ok(got.some(event => event.type === "sidebar_rows" && !event.rows && event.order?.channels && !event.order.channels.includes(channel)), "the archived room left with its list's order alone");

  const forYou = held.forYou;
  assert.equal((await s.send("POST", `/api/agents/${agents.vent}/board`, { actor: "agent", ops: [{ op: "todo_add", text: "Pick the night shift's alert channel." }] })).status, 200);
  got = await settled("a For you ask", sidebar => sidebar.forYou === forYou + 1);
  assert.ok(got.some(event => event.type === "sidebar_rows" && event.forYou === forYou + 1));

  const events = page.events.slice(from).filter(event => event.type === "sidebar" || event.type === "sidebar_rows");
  assert.deepEqual([...new Set(events.map(event => event.type))], ["sidebar_rows"], "none of these sends a page the whole sidebar");
});

test("a new layout reaches the page alone, with no row, and the rows after it follow", async () => {
  const saved = await s.send("PUT", "/api/sidebar/layout", { sections: [{ id: "sec_rows", name: "Rows", collapsed: false, sort: "name" }] });
  assert.equal(saved.status, 200);
  const got = await settled("a layout", sidebar => sidebar.layout?.sections.some(section => section.id === "sec_rows") === true);
  assert.deepEqual(got.map(event => (event.type === "sidebar_rows" ? Object.keys(event).sort() : event.type)), [["layout", "type"]]);
  await setStatus(ids.frontend, "running");
  const next = await settled("a flip after the layout", sidebar => row(sidebar, "dm_frontend-bro")?.status === "working");
  assert.deepEqual(next.map(event => event.type), ["sidebar_rows"]);
  await setStatus(ids.frontend, "idle");
  await settled("the flip back", sidebar => row(sidebar, "dm_frontend-bro")?.status === "idle");
});

test("a socket that joins while a change is on its way gets its hello first, and the rows after it follow the hello's sidebar", async () => {
  const boards = s.app.boards;
  const count = boards.forYouCount.bind(boards);
  let answer!: () => void;
  const wait = new Promise<void>(done => (answer = done));
  let hold = true;
  boards.forYouCount = async now => {
    if (hold) await wait;
    return count(now);
  };
  // The server starts a socket's hello, and its count read, before the socket's open reaches this side, so that read waits. A read
  // from here on, the sidebar event's among them, goes through.
  const late = await s.live("?sidebar=rows");
  hold = false;
  const made = await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "rows-late-room", members: [] });
  assert.equal(made.status, 200);
  await settled("a room made while the hello waits", sidebar => row(sidebar, made.body.id) !== undefined);
  const sidebarTypes = (events: readonly LiveEvent[]) => events.map(event => event.type).filter(type => type === "hello" || type === "sidebar" || type === "sidebar_rows");
  assert.deepEqual(sidebarTypes(late.events), [], "the waiting socket got no change of a sidebar it does not hold yet");
  answer();
  const hello = await late.waitFor((event): event is Extract<LiveEvent, { type: "hello" }> => event.type === "hello");
  boards.forYouCount = count;
  assert.ok(row(hello.sidebar, made.body.id), "the hello has the room made while it waited");
  assert.equal((await s.send("PATCH", `/api/rooms/${made.body.id}`, { name: "rows-late-renamed" })).status, 200);
  await settled("a rename after the late hello", sidebar => row(sidebar, made.body.id)?.name === "rows-late-renamed");
  const rows = await late.waitFor((event): event is RowsEvent => event.type === "sidebar_rows" && event.rows?.some(r => r.name === "rows-late-renamed") === true);
  const sidebars = late.events.filter(event => event.type === "sidebar" || event.type === "sidebar_rows");
  assert.deepEqual(sidebars, [rows], "the one change after the hello came once, as rows");
  assert.deepEqual(sidebarAfter(hello.sidebar, rows), await served());
  late.close();
});
