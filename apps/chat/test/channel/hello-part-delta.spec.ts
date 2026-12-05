import { expect, test, type Page } from "@playwright/test";
import { fakeLive, type Live, type LiveSocket } from "../fake-live.ts";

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

/** The first hello the server sent a socket, before the rig changed it. */
const helloOf = (socket: LiveSocket): Hello | undefined => {
  const text = socket.heard.find(one => one.startsWith('{"type":"hello"'));
  return text ? (JSON.parse(text) as Hello) : undefined;
};

/** The page's first hello names `target` as `old`; every later hello reaches the page as the server sent it. */
function rig(page: Page, target: Agent, old: string): Promise<Live> {
  return fakeLive(page, {
    arg: { id: target.id, old },
    fromServer: (text, socket, arg) => {
      if (socket.vars.staled || !text.startsWith('{"type":"hello"')) return text;
      socket.vars.staled = true;
      const hello = JSON.parse(text) as { agents?: { id: string; name: string }[] };
      if (!hello.agents) return text;
      return JSON.stringify({ ...hello, agents: hello.agents.map(one => (one.id === arg.id ? { ...one, name: arg.old } : one)) });
    },
  });
}

test("a socket that opens again while the page holds one agent otherwise gets only that agent whole, and the page shows the server's", async ({ page, request }) => {
  test.setTimeout(90_000);
  const agents = (await (await request.get("/api/agents")).json()) as Agent[];
  const target = agents[0]!;
  const old = `${target.name} old`;
  const live = await rig(page, target, old);
  await page.goto("/#/agents");
  // At box load 208 on 12-03 the first hello took over 30 s.
  await expect.poll(() => live.sockets.some(socket => helloOf(socket)), { timeout: 60_000 }).toBe(true);
  await expect(page.getByText(old).filter({ visible: true }).first(), "the page holds the old name").toBeVisible({ timeout: 30_000 });
  const opened = live.sockets.length;
  const open = live.sockets.findLast(socket => socket.opened && socket.closed === undefined)!;
  await live.close(open.index);
  await expect.poll(() => live.sockets.slice(opened).find(socket => helloOf(socket)) !== undefined, { timeout: 30_000 }).toBe(true);
  const next = live.sockets.slice(opened).find(socket => helloOf(socket))!;
  const url = new URL(next.url).searchParams;
  for (const param of ["ae", "te"]) expect(url.get(param), `the reopen names ${param}`).toMatch(/^([0-9a-f]{8})+$/);
  const hello = helloOf(next)!;
  expect("agents" in hello, "the agents go as a delta").toBe(false);
  const entries = hello.delta?.agents ?? [];
  const full = entries.filter((entry): entry is Agent => typeof entry !== "string");
  expect(full.find(one => one.id === target.id)?.name, "the agent the page held otherwise comes whole").toBe(target.name);
  expect(entries.filter(entry => typeof entry === "string").length, "the agents the page held come as their ids").toBeGreaterThan(0);
  // The Agents page draws its cards from the agents the hello and its delta left, with no read of its own.
  await expect(page.getByText(target.name, { exact: true }).filter({ visible: true }).first(), "the page shows the server's name").toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(old).filter({ visible: true }), "the old name is gone").toHaveCount(0);
});
