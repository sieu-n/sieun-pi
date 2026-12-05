import { expect, test, type Page } from "@playwright/test";
import { fakeLive, type RigSocket } from "../fake-live.ts";
import { VENT, conversation, open, row } from "../channel/helpers.ts";

/**
 * A DM whose agent is split into a comm thread and a work thread (agent-model.md phase 4). The fixture seeds no comm thread yet, so the
 * live socket gives ag_vent one: the untitled solo chat stands in for it, being a root thread that is no agent and no job.
 */
const DM = "dm_vent";
const COMM = "0f1e0000-0000-4000-8000-000000000008";
const NAMES = { dm: DM, comm: COMM };

type Split = { comm: "idle" | "working"; work: "idle" | "working" };
type Json = Record<string, unknown>;

/**
 * Runs in the page: adds the comm thread to ag_vent and dm_vent with the states in `socket.vars.split`, and keeps the server's last ag_vent
 * in `socket.state.vent` for `set`.
 */
const rewrite = (text: string, socket: RigSocket, { dm, comm }: typeof NAMES): string => {
  if (!/^\{"type":"(hello|agent|conversation)"/.test(text)) return text;
  const split = (socket.vars.split ?? { comm: "idle", work: "idle" }) as Split;
  const agent = (a: Json): Json => ({ ...(socket.state.vent = a), status: split.work, comm: [{ room: dm, thread: comm, status: split.comm }] });
  const room = (c: Json): Json => ({ ...c, commStatus: split.comm });
  const event = JSON.parse(text) as Json;
  if (event.type === "hello") {
    const agents = (event.agents as Json[]).map((a) => (a.id === "ag_vent" ? agent(a) : a));
    return JSON.stringify({ ...event, agents, conversations: (event.conversations as Json[]).map((c) => (c.id === dm ? room(c) : c)) });
  }
  if (event.type === "agent" && (event.agent as Json).id === "ag_vent") return JSON.stringify({ ...event, agent: agent(event.agent as Json) });
  if (event.type === "conversation" && (event.conversation as Json).id === dm) return JSON.stringify({ ...event, conversation: room(event.conversation as Json) });
  return text;
};

/** Adds the comm thread to ag_vent and dm_vent on the page's /api/live; `set` moves the comm and work states and sends the events the server would. */
async function splitVent(page: Page): Promise<{ set: (next: Split) => Promise<void>; send: (event: Json) => Promise<void> }> {
  const live = await fakeLive(page, { fromServer: rewrite, arg: NAMES });
  /** The page's newest socket has heard its hello, so a message sent on it reaches the page. */
  const ready = () => expect.poll(() => live.sockets.at(-1)?.heard.some((text) => text.startsWith('{"type":"hello"')), { timeout: 20_000 }).toBe(true);
  const send = async (event: Json) => {
    await ready();
    await live.send(JSON.stringify(event));
  };
  return {
    send,
    async set(next) {
      await ready();
      await live.set("split", next);
      await live.run((socket, { dm, comm }) => {
        const split = socket.vars.split as Split;
        const agent = { ...(socket.state.vent as Json), status: split.work, comm: [{ room: dm, thread: comm, status: split.comm }] };
        socket.toPage(JSON.stringify({ type: "agent", agent }));
        socket.toPage(JSON.stringify({ type: "status", conversation: dm, status: split.comm === "working" || split.work === "working" ? "working" : "idle" }));
      }, NAMES);
    },
  };
}

const ownerPost = (text: string) => ({
  kind: "message", id: "p999", seq: 999, at: Date.now(), author: { id: "owner", kind: "owner", name: "You", avatar: { initials: "Me", hue: 210 } },
  text, images: [], mentions: [], deliveries: [],
});

test("the 👀 an agent puts on the owner's post shows as a plain chip with no typing line, and the Main thread pill shows while the main thread runs", async ({ page }) => {
  const vent = await splitVent(page);
  await open(page, `#/c/${DM}`);
  const typing = page.locator(".typing");
  const pill = page.getByTestId("work-pill");
  await vent.send({ type: "items", conversation: DM, items: [ownerPost("so what is status?")] });
  await expect(row(page, "p999")).toContainText("so what is status?");
  await expect(pill).toHaveCount(0);

  await vent.set({ comm: "working", work: "idle" });
  const by = { id: "ag_vent", kind: "chat", name: "Vent", avatar: { initials: "Ve", hue: 120 } };
  await vent.send({ type: "items", conversation: DM, items: [{ ...ownerPost("so what is status?"), reactions: [{ emoji: "👀", by: [by] }] }] });
  const eyes = row(page, "p999").locator('[data-reaction="👀"]');
  await expect(eyes).toHaveAccessibleName("Vent reacted with :eyes:");
  await expect(eyes).toHaveAttribute("aria-pressed", "false");
  await expect(typing).not.toContainText("answering");
  await expect(pill).toHaveCount(0);

  await vent.set({ comm: "idle", work: "working" });
  await vent.send({ type: "items", conversation: DM, items: [ownerPost("so what is status?")] });
  await expect(eyes).toHaveCount(0);
  await expect(pill).toBeVisible();
  await expect(typing).not.toContainText("working now");

  await pill.click();
  await expect(page).toHaveURL(new RegExp(`#/c/${VENT}$`));
  await expect(conversation(page)).toHaveAttribute("data-conversation", VENT);
});

test("Show work opens the post's comm turn in a thread that is no agent and no job", async ({ page }) => {
  await page.route(`**/api/c/${DM}/items*`, async (route) => {
    const body = (await (await route.fetch()).json()) as { items: Json[] };
    const items = body.items.map((item) => (item.id === "p10" ? { ...item, work: { conversation: COMM, around: "e3" } } : item));
    await route.fulfill({ json: { ...body, items } });
  });
  await open(page, `#/c/${DM}`);
  // The flash lasts 2 s of page time (Timeline.svelte), which a check after the open can miss at box load, so the page notes each row it flashes.
  await page.evaluate(() => {
    const flashed: string[] = ((window as unknown as { flashed: string[] }).flashed = []);
    const note = (node: Node) => {
      if (!(node instanceof HTMLElement)) return;
      for (const one of [node, ...node.querySelectorAll<HTMLElement>("[data-flash]")]) if (one.hasAttribute("data-flash")) flashed.push(one.dataset.messageId ?? "");
    };
    new MutationObserver((records) => records.forEach((record) => (record.type === "attributes" ? note(record.target) : record.addedNodes.forEach(note))))
      .observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-flash"] });
  });
  await row(page, "p10").locator("[data-show-work]").click();
  await expect(page).toHaveURL(new RegExp(`#/c/${COMM}\\?m=e3$`));
  await expect(conversation(page)).toHaveAttribute("data-conversation", COMM);
  await expect.poll(() => page.evaluate(() => (window as unknown as { flashed: string[] }).flashed)).toHaveLength(1);
});

test("the agent's Threads tab lists its DM comm thread, which opens its transcript", async ({ page }) => {
  const vent = await splitVent(page);
  await open(page, "#/agents/ag_vent?section=threads", "agent-config");
  const threads = page.getByTestId("agent-config").getByRole("tabpanel");
  await expect(threads.getByRole("link", { name: "Main thread" })).toHaveAttribute("href", `#/c/${VENT}`);
  const comm = threads.locator(`[data-comm-thread="${COMM}"]`);
  await expect(comm).toHaveAttribute("data-room", DM);
  await expect(comm.getByRole("link", { name: "DM comm thread" })).toHaveAttribute("href", `#/c/${COMM}`);
  await vent.set({ comm: "working", work: "idle" });
  await expect(comm.getByRole("img", { name: "Working" })).toBeVisible();
  await expect(page.locator(`[role="gridcell"][data-agent-id="${COMM}"]`)).toHaveCount(0);
  await comm.getByRole("link", { name: "DM comm thread" }).click();
  await expect(conversation(page)).toHaveAttribute("data-conversation", COMM);
});
