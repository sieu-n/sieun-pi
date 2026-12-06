import { fakeLive } from "../fake-live";
import { expect, test } from "./helpers";

/**
 * The page reads a board without its finished steps' notes: on 11-29 agent factory's board was 139 KB with br, 313 of its 416 KB of JSON
 * the notes of 393 finished steps, and a first read took 1,027 ms at the owner's 200 ms round trip (~/work/d2-panels/summary.md). The
 * Board page still shows a finished step's first sentence once its Done fold opens, and its whole note on a click.
 */
const FIRST = "Released as release-1a2b3c4.";
const REST = "The walk of the 20-agents group read 0 of 20 board opens as a wait.";
const OPEN_NOTE = "Waits for the sweep. It runs for about ten minutes.";

test("a board comes without a finished step's note, and its Done fold shows the first sentence and a click the whole note", async ({ page, request, chatServer }) => {
  const agent = (await (await request.post(`${chatServer}/api/agents`, { data: { kind: "chat", name: `done notes ${Date.now().toString(36)}` } })).json()) as { id: string; room: string };
  const board = `${chatServer}/api/agents/${agent.id}/board`;
  try {
    const added = await request.post(board, { data: { actor: "agent", ops: [{ op: "plan_add", text: "Keep every panel answer.", note: `${FIRST} ${REST}` }, { op: "plan_add", text: "Cut the board read.", note: OPEN_NOTE }] } });
    const [done] = ((await added.json()) as { board: { plan: { id: string }[] } }).board.plan;
    expect((await request.post(board, { data: { actor: "agent", ops: [{ op: "plan_update", id: done!.id, status: "done" }] } })).ok()).toBe(true);

    // The page reads the board over HTTP, or over its socket when its read ahead of every agent's board left first (kept.svelte.ts `fetch`).
    // Until 12-06 the test waited for an HTTP read alone, which never comes once the read ahead went first, and timed out at 30 s (p595).
    const live = await fakeLive(page, { server: chatServer });
    const boardPath = `/api/agents/${agent.id}/board`;
    const httpReads: { query: string; answer: Promise<string> }[] = [];
    const asked: string[] = [];
    page.on("request", (r) => {
      if (new URL(r.url()).pathname.startsWith(`/api/agents/${agent.id}/board/notes`)) asked.push(new URL(r.url()).pathname);
    });
    page.on("response", (r) => {
      const url = new URL(r.url());
      if (r.request().method() === "GET" && url.pathname === boardPath) httpReads.push({ query: url.search, answer: r.text().catch(error => String(error)) });
    });
    const socketReads = () => live.sockets.flatMap(socket => socket.sent.map(text => JSON.parse(text) as { type: string; id: number; path?: string })
      .filter(command => command.type === "read" && command.path?.split("?")[0] === boardPath)
      .map(command => ({ query: command.path!.slice(boardPath.length), answer: socket.heard.find(text => text.startsWith('{"type":"answer"') && (JSON.parse(text) as { id: number }).id === command.id) })));
    await page.goto(`/#/board/${agent.id}`);

    // An open step shows its note as before, and no finished step's note is read while the Done fold is closed.
    const open = page.locator("[data-step]", { hasText: "Cut the board read." });
    await expect(open.locator(".note")).toHaveText("Waits for the sweep.");
    await expect.poll(() => httpReads.length + socketReads().filter(read => read.answer !== undefined).length).toBeGreaterThan(0);
    for (const read of [...httpReads, ...socketReads()]) {
      expect(read.query).toBe("?notes=open");
      expect(await read.answer ?? "").not.toContain(REST);
    }
    await open.locator(".note").click();
    await expect(open.locator(".note")).toHaveText(OPEN_NOTE);
    expect(asked).toEqual([]);

    await page.getByRole("button", { name: /^Done/, expanded: false }).click();
    const row = page.locator(`[data-step="${done!.id}"]`);
    await expect(row.locator(".note")).toHaveText(FIRST);
    await row.locator(".note").click();
    await expect(row.locator(".note")).toHaveText(`${FIRST} ${REST}`);
    expect(asked).toEqual([`/api/agents/${agent.id}/board/notes`, `/api/agents/${agent.id}/board/notes/${done!.id}`]);
    await row.locator(".note").click();
    await expect(row.locator(".note")).toHaveText(FIRST);

    // A step the agent closes while the fold shows gets its first sentence too.
    const [, second] = ((await (await request.get(board)).json()) as { board: { plan: { id: string }[] } }).board.plan;
    expect((await request.post(board, { data: { actor: "agent", ops: [{ op: "plan_update", id: second!.id, status: "done" }] } })).ok()).toBe(true);
    await expect(page.locator(`[data-step="${second!.id}"] .note`)).toHaveText("Waits for the sweep.");
  } finally {
    await request.patch(`${chatServer}/api/c/${agent.room}`, { data: { archived: true } });
  }
});
