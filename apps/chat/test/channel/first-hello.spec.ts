import { expect, test } from "@playwright/test";
import { fakeLive } from "../fake-live.ts";

/**
 * A page that holds no lists yet gets the first screen's rows in its hello and asks for the whole lists once its own calls are done
 * (server/hello-lists.ts `firstCut`, stores.svelte.ts `restDue`). On 12-01 a fresh page's whole hello was 625 KB on the wire, held a
 * 2.5 Mbit/s link 2 s and kept his first calls waiting about 330 ms (~/work/p497-own-calls/residual). Once the lists came, the page holds
 * every job the server lists and keeps them, so its next load names their digests.
 */
type Frame = { type: string; rest?: boolean; jobs?: unknown[]; parts?: number };

test("a fresh page's hello is a first cut, and the page then asks for and holds the whole lists", async ({ page }) => {
  const live = await fakeLive(page);
  const urls = () => live.sockets.map((socket) => socket.url);
  const sent = () => live.sockets.flatMap((socket) => socket.sent);
  const got = () =>
    live.sockets.flatMap((socket) => socket.heard.filter((text) => /^\{"type":"(hello|lists|list_part)"/.test(text)).map((text) => JSON.parse(text) as Frame));
  await page.goto("/");
  await expect.poll(() => got().some((f) => f.type === "hello"), { timeout: 15_000 }).toBe(true);
  expect(new URL(urls()[0]!).searchParams.get("first")).toBe("1");
  const hello = got().find((f) => f.type === "hello")!;
  expect(hello.rest, "the hello to a page with no lists is a first cut").toBe(true);

  await expect.poll(() => sent().some((m) => m.includes('"type":"lists"')), { timeout: 15_000, message: "the page asks for the whole lists" }).toBe(true);
  await expect.poll(() => got().some((f) => f.type === "lists"), { timeout: 15_000 }).toBe(true);
  const at = got().findIndex((f) => f.type === "lists");
  await expect.poll(() => (at < 0 ? -1 : got().slice(at + 1).filter((f) => f.type === "list_part").length), { timeout: 15_000 }).toBe(got()[at]?.parts ?? 0);
  const whole = got().slice(at).filter((f) => f.type === "lists" || f.type === "list_part").reduce((n, f) => n + (f.jobs?.length ?? 0), 0);
  expect(whole, "the whole lists carry more jobs than the first cut").toBeGreaterThan(hello.jobs?.length ?? 0);

  // A reload keeps the whole lists in IndexedDB, so its socket names their digests and gets no first cut. The page puts the lists' mark
  // after their last bucket (hello-keep.ts `putMark`), so the reload waits until the mark is there.
  const kept = () =>
    page.evaluate(async () => {
      if (!(await indexedDB.databases()).some((db) => db.name === "chat.pages")) return false;
      return new Promise<boolean>((resolve) => {
        const open = indexedDB.open("chat.pages");
        open.onerror = () => resolve(false);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains("pages")) {
            db.close();
            return resolve(false);
          }
          const get = db.transaction("pages").objectStore("pages").get(["hello-bucket", "mark"]);
          get.onsuccess = () => resolve(get.result !== undefined);
          get.onerror = () => resolve(false);
          get.transaction!.oncomplete = () => db.close();
        };
      });
    });
  await expect.poll(kept, { timeout: 15_000, message: "the page kept the whole lists" }).toBe(true);
  const before = live.sockets.length;
  await page.reload();
  await expect.poll(() => live.sockets.length, { timeout: 15_000 }).toBeGreaterThan(before);
  const again = new URL(urls().at(-1)!).searchParams;
  expect(again.get("first")).toBeNull();
  expect(again.get("jobs")).not.toBeNull();
});

test("the Agents page shows no job count while the page holds a first cut, and the whole count once the lists came", async ({ page }) => {
  const live = await fakeLive(page, {
    // The whole lists wait in the page until the test lets them through, with every message after them, in order.
    fromServer: (text, socket) => {
      const held = (socket.state.held ??= []) as string[];
      if (socket.state.going || !(text.startsWith('{"type":"lists"') || held.length)) return text;
      held.push(text);
      return null;
    },
  });
  const heldCount = async () => (live.sockets.length ? live.run((socket) => ((socket.state.held as string[] | undefined) ?? []).length, null) : 0);
  const letGo = () =>
    live.run((socket) => {
      socket.state.going = true;
      for (const text of (socket.state.held as string[] | undefined)?.splice(0) ?? []) socket.toPage(text);
    }, null);
  await page.goto("/#/agents");
  const vent = page.locator('[role="gridcell"][data-agent-id="ag_vent"]');
  await expect(vent).toBeVisible({ timeout: 15_000 });
  await expect.poll(heldCount, { timeout: 15_000, message: "the page asked for the lists, and they are held" }).toBeGreaterThan(0);
  // A card's count from a first cut would be short, as 16 for agent factory's 1,199 jobs on live 12-01: no card shows one yet.
  await expect(page.locator('[role="gridcell"] [data-jobs]')).toHaveCount(0);
  await letGo();
  await expect(vent.locator("[data-jobs]")).toHaveText(/\d+ jobs?/);
});
