import { expect, test } from "@playwright/test";
import { wholeHello } from "../channel/whole-hello.ts";
import { card, listJobs, openAgents, type Agent } from "./helpers.ts";

/**
 * A big hello goes over the socket as the hello and `list_part` messages (server/app.ts `helloMessages`), because a browser builds each
 * message's string in one task: on 11-25 the 2.5 MB cold hello of live :5184 held the page 528 to 697 ms at CPU rate 1. This proxy splits
 * the fixture's hello into one part per item and holds the last part back. Until it comes no card shows a job count that is short.
 *
 * A `job` event can reach the page before its hello: the server sends a socket its events from the moment it joins and the hello a
 * little later, 101 to 358 ms later in 5 opens of live :5184 on 11-29, where a job event went out 4 to 6 times a second. The page drew
 * a list of that one job, so a card with two jobs read "1 job, 1 working" until the hello came, as in 1 of 3 folder runs that day
 * (~/work/p445-agents-reds/flips/README.md). The proxy sends such an event before the hello and again between its parts.
 */
type Row = { id: string; thread: string; archived?: boolean; agent?: { id: string }; updatedAt?: number; "@t"?: 1 };
type Json = Record<string, unknown> & { type: string; agents?: Pick<Agent, "id" | "name">[]; jobs?: Row[]; conversations?: Json[]; times?: Record<string, number>; parts?: number };

test("a hello sent in parts shows each card's whole job count, and no short count before its last part", async ({ page, request }) => {
  const listed = await listJobs(request);
  test.skip(!listed.some((job) => job.agent && listed.filter((other) => other.agent?.id === job.agent!.id).length > 1), "needs an agent with two jobs");
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  /** The agents of the newest hello the page got, each with its count of jobs in that hello. */
  let cards: { id: string; name: string; jobs: number }[] | undefined;
  await page.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    // A fresh page's hello is a first cut (server/hello-lists.ts `firstCut`); the proxy splits the whole lists, as a hello carried them before.
    server.onMessage(wholeHello(server, (message) => {
      const event = JSON.parse(message) as Json;
      // The proxy plays the job list from the hello on: a job another spec starts or ends meanwhile would change a card's count.
      if (event.type === "job" || event.type === "job_removed") return;
      if (event.type !== "hello" || event.parts) return ws.send(message);
      const jobsOf = (id: string) => event.jobs!.filter((job) => !job.archived && job.agent?.id === id);
      const early = event.jobs!.find((job) => job.agent && jobsOf(job.agent.id).length > 1);
      // A job event carries the row with its time, which a hello's row leaves to `times` (shared/hello-buckets.ts).
      const send = () => early && ws.send(JSON.stringify({ type: "job", job: { ...early, "@t": undefined, updatedAt: early.updatedAt ?? event.times?.[early.thread] ?? 0 } }));
      const parts = [...event.jobs!.map((job) => ({ jobs: [job], conversations: [] })), ...event.conversations!.map((c) => ({ jobs: [], conversations: [c] }))];
      const [first, ...rest] = parts;
      send();
      ws.send(JSON.stringify({ ...event, ...first, parts: rest.length }));
      send();
      for (const part of rest.slice(0, -1)) ws.send(JSON.stringify({ type: "list_part", ...part }));
      void held.then(() => ws.send(JSON.stringify({ type: "list_part", ...rest.at(-1) })));
      cards = event.agents!.map((agent) => ({ id: agent.id, name: agent.name, jobs: jobsOf(agent.id).length }));
    }));
  });
  /** A card's count line, such as "3 jobs, 1 working". */
  const whole = (jobs: number) => new RegExp(`^${jobs} ${jobs === 1 ? "job" : "jobs"}(,|$)`);
  await openAgents(page);
  await expect.poll(() => cards).toBeDefined();
  // Other specs add and archive agents of their own while this one runs, so the grid's count is no steady number: 7 cards against the 6
  // listed in 4 of 5 folder runs on 11-30. The cards this test reads are the hello's agents with jobs.
  for (const agent of cards!) if (agent.jobs) await expect(card(page, agent)).toBeVisible();
  // The page builds its lists from a job event at its next frame, or 100 ms after the event (stores.svelte.ts `settleSoon`).
  await page.waitForTimeout(1_000);
  for (const agent of cards!) {
    const shown = await card(page, agent).locator("[data-jobs]").allTextContents();
    expect(shown.filter((text) => !whole(agent.jobs).test(text)), agent.name).toEqual([]);
  }
  release();
  // A page that opened its socket again got a new hello, whose counts are the ones it shows.
  await expect.poll(async () => {
    const wrong: string[] = [];
    for (const agent of cards!.filter((one) => one.jobs)) {
      const shown = await card(page, agent).locator("[data-jobs]").allTextContents();
      if (shown.length !== 1 || !whole(agent.jobs).test(shown[0]!)) wrong.push(`${agent.name}: ${shown.join(" | ") || "no count"}`);
    }
    return wrong;
  }).toEqual([]);
});
