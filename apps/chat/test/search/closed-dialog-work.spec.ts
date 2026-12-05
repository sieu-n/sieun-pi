import { expect, test } from "@playwright/test";
import { fakeLive } from "../fake-live.ts";

/**
 * The Cmd K dialog stays mounted while closed. On live build b02ca11 it still built its rows for every live event, which filtered and sorted
 * all 5,616 conversations about 77 times a minute on a page nobody touched (~/work/p466-mac-memory/webkit/idle-f1.txt, p495). The page runs
 * on the vite dev server here, so each array's stack names the module that built it.
 */
const mod = process.platform === "darwin" ? "Meta" : "Control";
const EXTRA = 5600;
const BIG = 1000;

test.use({ baseURL: `http://127.0.0.1:${process.env.CHAT_WEB_PORT ?? 5187}` });

declare global {
  interface Window { searchArrays: number }
}

const extra = (n: number, at: number) => ({
  id: `closed-dialog-${n}`,
  kind: (["solo", "channel", "dm", "job"] as const)[n % 4],
  name: `closed dialog ${n}`,
  status: "idle",
  archived: n % 7 === 0,
  lastActivityAt: at,
  preview: `preview ${n}`,
  unread: 0,
  hasNew: false,
  working: [],
});

test("a closed Cmd K builds no array of every conversation per live event, and opens on the same Recent activity rows", async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript(({ big }) => {
    window.searchArrays = 0;
    for (const name of ["filter", "map", "sort", "slice", "flatMap", "concat"] as const) {
      const own = Array.prototype[name] as (...args: unknown[]) => unknown;
      Object.defineProperty(Array.prototype, name, {
        configurable: true,
        writable: true,
        value(this: unknown[], ...args: unknown[]) {
          if (this.length >= big && new Error().stack?.includes("/src/pages/search/")) window.searchArrays += 1;
          return own.apply(this, args);
        },
      });
    }
  }, { big: BIG });
  const start = Date.now() - 60_000;
  const extras = Array.from({ length: EXTRA }, (_, n) => extra(n, start - Math.floor(n / 3) * 1000));
  // A fresh page gets a first cut of the lists and then the whole lists, which would drop the extra rows; one whole hello keeps them.
  const live = await fakeLive(page, {
    whole: true,
    arg: { extras },
    fromServer: (text, _socket, { extras }) => {
      if (!text.startsWith('{"type":"hello"')) return text;
      const hello = JSON.parse(text) as { conversations: unknown[] };
      hello.conversations.push(...extras);
      return JSON.stringify(hello);
    },
  });
  await page.goto("/#/c/ch_general");
  await expect(page.getByTestId("timeline").first()).toBeVisible({ timeout: 20_000 });
  const listed = () => page.evaluate(async () => {
    const { conversations } = await import(/* @vite-ignore */ "/src/lib/api/index.ts");
    return conversations.list.length;
  });
  await expect.poll(listed, { timeout: 15_000 }).toBeGreaterThan(EXTRA);
  // The dialog is a lazy page that mounts after the first screen, and once the page is idle it reads the feed of recent messages
  // (search/recent.ts), which sorts the whole feed. The feed is every post the shared fixture holds: other specs had written 2,063 by the
  // time this test started in the daily run of 12-05, so that one-time read landed among the events and failed the count below. The count
  // starts only after the dialog mounted and its read ended.
  const settled = () => page.evaluate(async () => {
    const { PAGES } = await import(/* @vite-ignore */ "/src/lib/shell/lazy-pages.svelte.ts");
    const { recentMessages } = await import(/* @vite-ignore */ "/src/pages/search/recent.ts");
    const recent = recentMessages as unknown as { reading?: Promise<void>; feed: { newest?: number } };
    return !!PAGES.searchDialog.component && recent.reading === undefined && recent.feed.newest !== undefined;
  });
  await expect.poll(settled, { timeout: 30_000 }).toBe(true);
  await page.waitForTimeout(500);

  await page.evaluate(() => (window.searchArrays = 0));
  const later = Date.now() + 60_000;
  const events: string[] = [];
  for (let n = 0; n < 100; n++) {
    const one = (n * 37) % EXTRA;
    const pairSharesTime = later + Math.floor(n / 2) * 1000;
    events.push(JSON.stringify({ type: "conversation", conversation: extra(one, pairSharesTime) }));
    events.push(JSON.stringify({ type: "status", conversation: `closed-dialog-${one}`, status: n % 2 ? "idle" : "working" }));
  }
  // The page hands itself each event 20 ms apart, so no event waits on a round trip to this process.
  await live.run((socket, events) => new Promise<void>(resolve => {
    const next = (at: number) => {
      if (at === events.length) return resolve();
      socket.toPage(events[at]!);
      setTimeout(() => next(at + 1), 20);
    };
    next(0);
  }), events);
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.searchArrays)).toBe(0);

  await page.keyboard.press(`${mod}+k`);
  const recent = page.locator('[data-search-palette] [data-group="Recent activity"] [data-search-result]');
  await expect(recent).toHaveCount(4);
  const { shown, expected } = await page.evaluate(async () => {
    const { conversations } = await import(/* @vite-ignore */ "/src/lib/api/index.ts");
    const rows = [...document.querySelectorAll('[data-search-palette] [data-group="Recent activity"] [data-search-result]')];
    const live = conversations.list.filter((one: { archived: boolean }) => !one.archived);
    const newest = live.sort((a: { lastActivityAt: number }, b: { lastActivityAt: number }) => b.lastActivityAt - a.lastActivityAt).slice(0, 4);
    return { shown: rows.map(row => row.getAttribute("data-key")), expected: newest.map((one: { id: string }) => `conversation:${one.id}`) };
  });
  expect(shown).toEqual(expected);
  expect(expected.every(key => key.startsWith("conversation:closed-dialog-"))).toBe(true);
});
