import { expect, test } from "@playwright/test";
import { fakeLive } from "../fake-live.ts";
import { archiveAgent, uniqueName, type Agent } from "./helpers.ts";

// A box with 80 busy cores slows a cold page, so each walk gets 60 s.
test.describe.configure({ timeout: 60_000 });

/**
 * A busy agent flips between working and sleeping at every model call (pi-host says sleeping while a run waits for a slot or an account),
 * and each flip brings the page a new live card. On 11-27 a walk of the live page saw the open agent's account chip read the pool again at
 * each new card, ag_devops-guy's 25 times in 3 min, and its config read again at each flip (~/work/p354-reread-walk). The spec sends the
 * flips over the live socket and counts the reads the open agent page sends after it settled.
 */
test("an open agent whose run flips between working and sleeping reads its accounts and config no more", async ({ page, request }) => {
  // The spec owns its agent, a test agent, which no other spec's post starts a run of and no server event names to every page.
  const made = await request.post("/api/agents", { data: { name: uniqueName("spec flips"), test: true } });
  expect(made.ok()).toBeTruthy();
  const agent = (await made.json()) as Agent & { thread: string; room: string };
  const own = new Set([agent.id, agent.thread, agent.room]);
  // The spec plays the agent's run, so the card it sends after each hello has the status it sent last, as a server's hello has. Under load
  // the page gives up a socket that is slow to open or to answer a ping and opens the next (live.svelte.ts `tick`), whose hello lists the
  // agents anew: on 11-29 at load 190 to 310 that lost the status in 2 of 10 runs alone (~/work/p445-agents-reds/flips).
  // The page-side change reads the status it sent last from `socket.vars.played`, which `live.set` keeps across sockets and reloads.
  const live = await fakeLive(page, {
    arg: { own: [...own], card: agent },
    fromServer: (text, socket, { own, card }) => {
      const event = JSON.parse(text) as { type?: string; conversation?: string };
      // The page watches the work thread of each agent it lists, and the server answers a watch with the thread's status, idle here.
      // The spec plays the agent's run, so the server's word on it stays out.
      if (event.type === "status" && own.includes(event.conversation ?? "")) return null;
      if (event.type !== "hello") return text;
      // A hello lists no test agent, so the agent's card follows each one.
      return [text, JSON.stringify({ type: "agent", agent: { ...card, status: socket.vars.played ?? card.status } })];
    },
  });
  // The newest socket that heard a hello, which the page took the card from.
  const greeted = () => live.sockets.findLast(socket => socket.heard.some(one => one.startsWith('{"type":"hello"')) && socket.closed === undefined);
  const reads: string[] = [];
  page.on("request", (sent) => {
    const url = new URL(sent.url());
    if (sent.method() === "GET" && (url.pathname === "/api/accounts" || url.pathname === `/api/agents/${agent.id}/config`)) reads.push(url.pathname);
  });
  try {
    await page.goto(`/#/agents/${agent.id}`);
    const panel = page.getByTestId("agent-config");
    await expect(panel.getByTestId("account-chip")).toBeVisible({ timeout: 20_000 });
    // The page draws the chip from its HTTP reads, which can land before its socket's hello, and a status that comes before the hello
    // finds no card to change, so the panel stays idle: 4 folder runs on 11-29 failed that way (~/work/p445-agents-reds/flips).
    await expect.poll(() => greeted() !== undefined).toBe(true);
    const status = async (next: Agent["status"]) => {
      await live.set("played", next);
      await live.send(JSON.stringify({ type: "status", conversation: agent.id, status: next }), greeted()!.index);
    };
    // The run starts: a real change, which reads the config once.
    await status("working");
    await expect(panel.locator(".line")).toHaveAttribute("data-status", "working");
    await page.waitForTimeout(1_500);
    const before = reads.length;
    for (let flip = 1; flip <= 10; flip += 1) {
      await status(flip % 2 ? "sleeping" : "working");
      await page.waitForTimeout(200);
    }
    await expect(panel.locator(".line")).toHaveAttribute("data-status", /working|sleeping/);
    await page.waitForTimeout(1_000);
    expect(reads.slice(before)).toEqual([]);
  } finally {
    await archiveAgent(request, agent.id);
  }
});
