import { expect, test } from "@playwright/test";
import { fakeLive } from "../fake-live";

/**
 * A key in the Cmd K field runs the page's own matches and builds the rows before the frame that shows it. On live on 12-02 the page held
 * about 8,400 conversations and a feed of 1,590 recent messages, and the box Chrome ran 18 ms of script a Cmd K key, against 0.3 ms for a
 * bare input (owner #sw-factory-build p292, "why is typing/scrolling often laggy"; ~/work/p495-his-own-keys/fix-cmdk.md). Each key built a
 * row and walked lists for every conversation, and compared every word of every feed post with every word typed. The spec counts that
 * work, since the ms of a key on a shared box move with its load: arrays as long as the conversation list that a key walks with an array
 * method, and String.prototype.startsWith calls, which the old word-by-word count made once per word and typed word.
 */
const mod = process.platform === "darwin" ? "Meta" : "Control";
const ROOMS = 3000;
const JOBS = 6000;
const FEED = 4000;
const SENTENCE = "the quick brown fox jumps over a lazy dog while";

declare global {
  interface Window { keyMs: number[]; keyWork: { lists: number; startsWith: number; on: boolean } }
}

/** A feed post of 300 words, which holds each word of the sentence in one post of 4, so fewer posts match as more words are typed. */
const OTHER = Array.from({ length: 400 }, (_, n) => `word${n.toString(36)}x`);
const post = (n: number, at: number) => {
  const words = SENTENCE.split(" ").filter((_, i) => (n + i) % 4 === 0);
  const text = Array.from({ length: 300 }, (_, k) => (k % 23 === 0 && words.length ? words[k % words.length] : OTHER[(n * 31 + k * 17) % OTHER.length])).join(" ");
  return {
    id: `ch_general/feed-${n}`,
    conversation: { id: "ch_general", kind: "channel", name: "general" },
    messageId: `feed-${n}`,
    author: { id: "owner", name: "You", kind: "owner" },
    at,
    kind: "post",
    role: "owner",
    where: "root",
    link: `#/c/ch_general?m=feed-${n}`,
    snippet: text,
    text,
  };
};

test("a Cmd K key walks no list of every conversation and no word of every feed post", async ({ page }) => {
  test.setTimeout(120_000);
  const now = Date.now();
  await page.addInitScript(({ big }) => {
    window.keyWork = { lists: 0, startsWith: 0, on: false };
    // Only methods that always walk the whole array count, so a `find` that stops at the open room does not.
    for (const name of ["filter", "map", "flatMap", "forEach", "reduce", "sort"] as const) {
      const own = Array.prototype[name] as (...args: unknown[]) => unknown;
      Object.defineProperty(Array.prototype, name, {
        configurable: true,
        writable: true,
        value(this: unknown[], ...args: unknown[]) {
          if (window.keyWork.on && this.length >= big) window.keyWork.lists += 1;
          return own.apply(this, args);
        },
      });
    }
    const startsWith = String.prototype.startsWith;
    Object.defineProperty(String.prototype, "startsWith", {
      configurable: true,
      writable: true,
      value(this: string, ...args: [string, number?]) {
        if (window.keyWork.on) window.keyWork.startsWith += 1;
        return startsWith.apply(this, args);
      },
    });
  }, { big: ROOMS + JOBS });
  // The page itself adds the rooms to each hello and `lists` answer, so its socket opens and hears the server with no trip through the test.
  // A hello can hold a first cut of the lists, and the `lists` answer that follows replaces them, so both carry the extra rows.
  // A slice compare, not startsWith, so this change adds no call to the count while keys run.
  await fakeLive(page, {
    fromServer: (text, _socket, { rooms, jobs, now }) => {
      const head = text.slice(0, 15);
      if (head !== '{"type":"hello"' && head !== '{"type":"lists"') return text;
      const lists = JSON.parse(text) as { conversations: unknown[] };
      for (let n = 0; n < rooms; n++) {
        lists.conversations.push({
          id: `key-script-${n}`,
          kind: n < jobs ? "job" : (["solo", "channel", "dm"] as const)[n % 3],
          name: `${n % 5 ? "quick" : "slow"} room ${n}`,
          status: "idle",
          archived: n % 7 === 0,
          lastActivityAt: now - n * 1000,
          preview: `preview ${n}`,
          unread: 0,
          hasNew: false,
          working: [],
        });
      }
      return JSON.stringify(lists);
    },
    arg: { rooms: ROOMS + JOBS, jobs: JOBS, now },
  });
  const hits = Array.from({ length: FEED }, (_, n) => post(n, now - n * 60_000));
  // A read with `after` asks only for the posts written since, as the server answers it.
  await page.route(/\/api\/search\/recent/, route => {
    const after = Number(new URL(route.request().url()).searchParams.get("after") ?? 0);
    const newer = hits.filter(hit => hit.at > after);
    return route.fulfill({ json: { hits: newer, total: newer.length } });
  });
  // The server's answer is the same brief page of 20 hits for every key, as the server cuts a snippet near 36 words.
  const answer = hits.slice(0, 20).map(({ text, ...hit }) => ({ ...hit, snippet: text.split(" ").slice(0, 36).join(" ") }));
  await page.route(/\/api\/search\?/, route => route.fulfill({ json: { hits: answer, total: FEED } }));
  const feed = page.waitForResponse(response => response.url().includes("/api/search/recent"));
  await page.goto("/#/c/ch_general");
  await expect(page.getByTestId("timeline").first()).toBeVisible({ timeout: 20_000 });
  await feed;
  await page.waitForTimeout(1000);

  await page.keyboard.press(`${mod}+k`);
  const field = page.locator("[data-search-palette]").getByRole("combobox");
  await expect(field).toBeFocused();
  await page.evaluate(() => {
    window.keyMs = [];
    let down: number | undefined;
    addEventListener("keydown", event => (down = event.timeStamp), { capture: true });
    addEventListener("input", () => {
      if (down !== undefined) window.keyMs.push(performance.now() - down);
      down = undefined;
    });
    window.keyWork.on = true;
  });
  // One typing action, so the run's trace takes no page snapshot between two keys.
  await page.keyboard.type(SENTENCE, { delay: 60 });
  await expect(page.locator("[data-search-palette] [role=group][aria-label='Messages'] [data-search-result]").first()).toBeVisible();
  const { keyMs, work } = await page.evaluate(() => ({ keyMs: window.keyMs.sort((a, b) => a - b), work: { ...window.keyWork } }));
  expect(keyMs.length).toBe(SENTENCE.length);
  const perKey = { lists: work.lists / keyMs.length, startsWith: work.startsWith / keyMs.length };
  console.log(`Cmd K key ms p50 ${keyMs[keyMs.length >> 1]!.toFixed(1)}, p90 ${keyMs[Math.floor(keyMs.length * 0.9)]!.toFixed(1)}; a key: ${perKey.lists.toFixed(1)} walks of a whole list, ${Math.round(perKey.startsWith)} startsWith calls`);
  expect(perKey.lists).toBeLessThan(1);
  // A key's posts that hold a typed word cost a few calls each; the old count made about 4,000 posts x 300 words a typed word.
  expect(perKey.startsWith).toBeLessThan(20_000);
});
