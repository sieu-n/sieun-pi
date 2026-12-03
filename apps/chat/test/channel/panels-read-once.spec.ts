import { expect, test } from "@playwright/test";
import { open, tag } from "./helpers";

/**
 * Until 12-03 a page read an agent's check-in and jobs panels ahead again 100 s (read-ahead.ts `READ_AGAIN_MS`) after each move of the
 * agent's activity, whether the panel changed or not: on live release-4d8b1ea that was 597 of a page's 832 calls in 27 min, and contact
 * finder's check-in came back the same 581 bytes 47 times (~/work/p466-mac-memory/webkit/ahead/alloc2/read-ahead-by-room.md). A panel no
 * event keeps current is now read ahead once a page, and again when it opens (stores.svelte.ts `readOnce`).
 */
test.describe.configure({ timeout: 300_000 });

test("an agent's check-in and jobs panels are read ahead once, and its later activity reads neither again", async ({ page, request }) => {
  const agent = (await (await request.post("/api/agents", { data: { kind: "chat", name: `panels once ${tag()}` } })).json()) as { id: string; thread: string };
  const paths = [`/api/agents/${agent.id}/check-in`, `/api/agents/${agent.id}/agents`];
  const asked: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (r.method() === "GET" && paths.includes(path)) asked.push(path);
  });
  await open(page, "#/c/ch_general");
  await expect.poll(() => paths.every((path) => asked.includes(path)), { timeout: 60_000 }).toBe(true);
  const first = asked.length;

  // A turn of its work thread moves the agent's activity, and the agent is at rest again after it.
  const before = Date.now();
  expect((await request.post(`/api/c/${agent.thread}/send`, { data: { text: `quiet panels ${tag()}`, requestId: crypto.randomUUID() } })).ok()).toBe(true);
  await expect.poll(async () => {
    const list = (await (await request.get("/api/agents")).json()) as { id: string; updatedAt: number; status: string }[];
    const row = list.find((one) => one.id === agent.id);
    return !!row && row.updatedAt > before && row.status === "idle";
  }, { timeout: 60_000 }).toBe(true);
  // Past `READ_AGAIN_MS` and the page's next list change.
  await page.waitForTimeout(110_000);
  expect(asked.length, asked.join(", ")).toBe(first);
});
