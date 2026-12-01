import { expect, test, type Page } from "@playwright/test";
import { liveSocket, open, tag } from "../channel/helpers";

/**
 * The page asks its socket for a sidebar change as rows (`sidebar=rows`, web/src/lib/api/live.svelte.ts) and puts each one on the sidebar
 * it holds (stores.svelte.ts, shared/sidebar-rows.ts). Until 11-30 every change sent every open page the whole sidebar, 18 KB on live
 * :5184, 35 times in one minute for status flips of 1 to 4 rows (~/work/p466-mac-memory/sidebar-rows/measure.md). A page that stops
 * asking gets whole sidebars again and still draws right, so this spec reads the socket: the address asks for rows, and after the hello
 * the page gets `sidebar_rows` messages and no whole `sidebar`, also while other specs change rooms and layouts on the same server.
 * test/server/sidebar-rows.test.ts checks the rows of each kind of change.
 */
const sidebar = (page: Page) => page.getByRole("navigation", { name: "Conversations" });

type SidebarFrame = { type: string; text: string };

test("a room made, renamed and archived elsewhere shows in the sidebar from the rows the socket brings", async ({ page, request }) => {
  const socket = liveSocket(page);
  await open(page, "#/c/ch_general");
  const ws = await socket;
  expect(new URL(ws.url()).searchParams.get("sidebar")).toBe("rows");
  const frames: SidebarFrame[] = [];
  ws.on("framereceived", (frame) => {
    const text = String(frame.payload);
    const type = /^\{"type":"(sidebar(?:_rows)?)"/.exec(text)?.[1];
    if (type) frames.push({ type, text });
  });
  const naming = (word: string) => frames.filter((frame) => frame.text.includes(word)).length;

  const word = tag();
  const created = await request.post("/api/rooms", { data: { kind: "channel", name: `rows-${word}`, members: [] } });
  expect(created.ok()).toBe(true);
  const { id } = (await created.json()) as { id: string };
  await expect(sidebar(page).getByText(`rows-${word}`, { exact: true })).toBeVisible();
  expect(naming(id)).toBeGreaterThan(0);

  expect((await request.patch(`/api/rooms/${id}`, { data: { name: `rows-renamed-${word}` } })).ok()).toBe(true);
  await expect(sidebar(page).getByText(`rows-renamed-${word}`, { exact: true })).toBeVisible();
  await expect(sidebar(page).getByText(`rows-${word}`, { exact: true })).toHaveCount(0);
  expect(naming(`rows-renamed-${word}`)).toBeGreaterThan(0);

  const before = frames.length;
  expect((await request.patch(`/api/rooms/${id}`, { data: { archived: true } })).ok()).toBe(true);
  await expect(sidebar(page).getByText(`rows-renamed-${word}`, { exact: true })).toHaveCount(0);
  // The archive came as the channels' new order, which names the room no more.
  expect(frames.slice(before).some((frame) => frame.text.includes('"order"') && !frame.text.includes(id))).toBe(true);
  expect(frames.filter((frame) => frame.type !== "sidebar_rows")).toEqual([]);
});
