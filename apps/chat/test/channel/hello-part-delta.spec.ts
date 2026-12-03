import { expect, test, type Page } from "@playwright/test";

/**
 * A page whose socket drops names each agent's and each thread time's digest (`ae`, `te`), and the next hello carries only the agents and
 * times it does not hold (shared/hello-parts.ts `partDelta`), which the page puts together with its own (stores.svelte.ts `filling`).
 * Until 12-03 a return whose agents differed in one byte got all of them: 17 agents, 20,954 characters on live.
 *
 * The rig hands the page a first hello in which one agent has an old name, so the page holds that agent otherwise than the server, as a
 * page that missed the agent's event does, and changes nothing on the server, which the other specs of the run share.
 */
type Agent = { id: string; name: string };
type Hello = { type: "hello"; same?: string[]; agents?: Agent[]; delta?: { agents?: (string | Agent)[] } };
type Socket = { url: string; hello?: Hello; close: () => void };

async function rig(page: Page, stale: (agents: Agent[]) => Agent[]): Promise<Socket[]> {
  const sockets: Socket[] = [];
  await page.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    const socket: Socket = { url: ws.url(), close: () => ws.close() };
    sockets.push(socket);
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      let text = String(message);
      if (!socket.hello && text.startsWith('{"type":"hello"')) {
        const hello = JSON.parse(text) as Hello;
        socket.hello = hello;
        if (sockets.length === 1 && hello.agents) text = JSON.stringify({ ...hello, agents: stale(hello.agents) });
      }
      ws.send(text);
    });
  });
  return sockets;
}

test("a socket that opens again while the page holds one agent otherwise gets only that agent whole, and the page shows the server's", async ({ page, request }) => {
  test.setTimeout(90_000);
  const agents = (await (await request.get("/api/agents")).json()) as Agent[];
  const target = agents[0]!;
  const old = `${target.name} old`;
  const sockets = await rig(page, list => list.map(one => (one.id === target.id ? { ...one, name: old } : one)));
  await page.goto("/#/agents");
  // At box load 208 on 12-03 the first hello took over 30 s.
  await expect.poll(() => sockets[0]?.hello !== undefined, { timeout: 60_000 }).toBe(true);
  await expect(page.getByText(old).filter({ visible: true }).first(), "the page holds the old name").toBeVisible({ timeout: 30_000 });
  const opened = sockets.length;
  sockets.at(-1)!.close();
  await expect.poll(() => sockets.slice(opened).find(socket => socket.hello) !== undefined, { timeout: 30_000 }).toBe(true);
  const next = sockets.slice(opened).find(socket => socket.hello)!;
  const url = new URL(next.url).searchParams;
  for (const param of ["ae", "te"]) expect(url.get(param), `the reopen names ${param}`).toMatch(/^([0-9a-f]{8})+$/);
  const hello = next.hello!;
  expect("agents" in hello, "the agents go as a delta").toBe(false);
  const entries = hello.delta?.agents ?? [];
  const full = entries.filter((entry): entry is Agent => typeof entry !== "string");
  expect(full.find(one => one.id === target.id)?.name, "the agent the page held otherwise comes whole").toBe(target.name);
  expect(entries.filter(entry => typeof entry === "string").length, "the agents the page held come as their ids").toBeGreaterThan(0);
  // The Agents page draws its cards from the agents the hello and its delta left, with no read of its own.
  await expect(page.getByText(target.name, { exact: true }).filter({ visible: true }).first(), "the page shows the server's name").toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(old).filter({ visible: true }), "the old name is gone").toHaveCount(0);
});
