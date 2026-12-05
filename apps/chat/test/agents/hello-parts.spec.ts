import { expect, test } from "@playwright/test";
import { fakeLive } from "../fake-live.ts";
import { listJobs, openAgents, type Agent } from "./helpers.ts";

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
type Json = Record<string, unknown> & { type: string; agents?: (Pick<Agent, "id" | "name"> & { jobCount?: number })[]; jobs?: Row[]; conversations?: Json[]; times?: Record<string, number>; parts?: number };
type Cards = { id: string; name: string; jobs: number }[];

test("a hello sent in parts shows each card's whole job count, and no short count before its last part", async ({ page, request }) => {
  const listed = await listJobs(request);
  test.skip(!listed.some((job) => job.agent && listed.filter((other) => other.agent?.id === job.agent!.id).length > 1), "needs an agent with two jobs");
  // The proxy runs in the page (test/fake-live.ts). A fresh page's hello is a first cut (server/hello-lists.ts `firstCut`); `whole` turns
  // it into one whole hello, which the proxy splits into parts, as a hello carried them before.
  const live = await fakeLive(page, {
    whole: true,
    fromServer: (raw, socket) => {
      let text = raw;
      const event = JSON.parse(text) as Json;
      // The proxy plays the job list from the hello on: a job another spec starts or ends meanwhile would change a card's count.
      if (event.type === "job" || event.type === "job_removed") return null;
      // A card's total is its agent's `jobCount` (server/threads.ts `withJobCount`), which an `agent` event brings again when a job comes, such
      // as the fixture's board check-in job "check-in Vent 18:27" in a run on 12-05; the proxy keeps the hello's count.
      const counts = socket.state.counts as Record<string, number> | undefined;
      if (event.type === "agent" && counts) {
        const agent = event.agent as { id: string; jobCount?: number };
        text = agent.id in counts ? JSON.stringify({ ...event, agent: { ...agent, jobCount: counts[agent.id] } }) : text;
      }
      const queue = socket.state.queue as string[] | undefined;
      if (queue) {
        queue.push(text);
        return null;
      }
      if (event.type !== "hello" || event.parts) return text;
      const jobsOf = (id: string) => event.jobs!.filter((job) => !job.archived && job.agent?.id === id);
      const early = event.jobs!.find((job) => job.agent && jobsOf(job.agent.id).length > 1);
      // A job event carries the row with its time, which a hello's row leaves to `times` (shared/hello-buckets.ts).
      const jobEvent = early ? [JSON.stringify({ type: "job", job: { ...early, "@t": undefined, updatedAt: early.updatedAt ?? event.times?.[early.thread] ?? 0 } })] : [];
      const parts = [...event.jobs!.map((job) => ({ jobs: [job], conversations: [] })), ...event.conversations!.map((c) => ({ jobs: [], conversations: [c] }))];
      const [first, ...rest] = parts;
      const last = JSON.stringify({ type: "list_part", ...rest.at(-1) });
      // The agents of the newest hello the page got, each with its count of jobs in that hello, which the card reads from `jobCount` when the
      // agent carries one; the test reads them from the page.
      const total = (agent: Pick<Agent, "id"> & { jobCount?: number }) => agent.jobCount ?? jobsOf(agent.id).length;
      socket.state.counts = Object.fromEntries(event.agents!.flatMap((agent) => (agent.jobCount === undefined ? [] : [[agent.id, agent.jobCount]])));
      (window as unknown as { helloPartsCards?: unknown }).helloPartsCards = event.agents!.map((agent) => ({ id: agent.id, name: agent.name, jobs: total(agent) }));
      // The last part waits for the test's release (socket.vars.released), which hands it from socket.state.last.
      if (!socket.vars.released) socket.state.last = last;
      // The page builds its lists from a job event at its next quiet frame, or on a 100 ms timer it sets at the event (stores.svelte.ts
      // `settleSoon`, LIST_BUILD_GAP_MS). What follows each job event waits for the first of two frames or a timer set after the page's,
      // as when the server's messages come in tasks of their own. Messages that come meanwhile wait in order.
      const held: string[] = [];
      socket.state.queue = held;
      const frames = () => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        setTimeout(resolve, 100);
      });
      void (async () => {
        for (const one of jobEvent) socket.toPage(one);
        await frames();
        socket.toPage(JSON.stringify({ ...event, ...first, parts: rest.length }));
        for (const one of jobEvent) socket.toPage(one);
        await frames();
        for (const part of rest.slice(0, -1)) socket.toPage(JSON.stringify({ type: "list_part", ...part }));
        // Only the last part is held now; the test's release hands it from here on, so it never comes before the others.
        socket.state.held = true;
        (window as unknown as { helloPartsHeld?: boolean }).helloPartsHeld = true;
        if (socket.vars.released && typeof socket.state.last === "string") {
          socket.toPage(last);
          delete socket.state.last;
        }
        delete socket.state.queue;
        for (const one of held) socket.toPage(one);
      })();
      return null;
    },
  });
  /**
   * The agents of the newest hello the page got, each with the count lines its card shows, read in one call: at box load 200 each
   * Playwright call took 1 to 3 s, so one call per card ran past the test's time.
   */
  const read = () => page.evaluate(() => {
    const { helloPartsCards = [], helloPartsHeld = false } = window as unknown as { helloPartsCards?: Cards; helloPartsHeld?: boolean };
    const cards = helloPartsCards.map((agent) => {
      const cell = document.querySelector(`[role="gridcell"][data-agent-id="${CSS.escape(agent.id)}"]`);
      return { ...agent, card: !!cell, shown: [...(cell?.querySelectorAll("[data-jobs]") ?? [])].map((one) => one.textContent ?? "") };
    });
    return { held: helloPartsHeld, cards };
  });
  /** The count lines of the hello's agents with jobs that are not the whole count, such as "Vent: 1 job, 1 working". */
  const short = (cards: Awaited<ReturnType<typeof read>>["cards"], each: (agent: (typeof cards)[number]) => boolean) =>
    cards.filter((agent) => agent.jobs && !each(agent)).map((agent) => `${agent.name}: ${agent.shown.join(" | ") || "no count"}`);
  /** A card's count line, such as "3 jobs, 1 working". */
  const whole = (jobs: number) => new RegExp(`^${jobs} ${jobs === 1 ? "job" : "jobs"}(,|$)`);
  await openAgents(page);
  // Other specs add and archive agents of their own while this one runs, so the grid's count is no steady number: 7 cards against the 6
  // listed in 4 of 5 folder runs on 11-30. The cards this test reads are the hello's agents with jobs.
  await expect.poll(async () => {
    const { held, cards } = await read();
    return held && cards.some((agent) => agent.jobs) && cards.every((agent) => !agent.jobs || agent.card);
  }).toBe(true);
  // The page builds its lists from a job event at its next frame, or 100 ms after the event (stores.svelte.ts `settleSoon`).
  await page.waitForTimeout(1_000);
  expect(short((await read()).cards, (agent) => agent.shown.every((text) => whole(agent.jobs).test(text)))).toEqual([]);
  await live.set("released", true);
  for (const socket of live.sockets.filter((one) => one.opened && one.closed === undefined)) {
    await live.run((handle) => {
      if (!handle.state.held || typeof handle.state.last !== "string") return;
      handle.toPage(handle.state.last);
      delete handle.state.last;
    }, null, socket.index).catch(() => undefined);
  }
  // A page that opened its socket again got a new hello, whose counts are the ones it shows.
  await expect.poll(async () => short((await read()).cards, (agent) => agent.shown.length === 1 && whole(agent.jobs).test(agent.shown[0]!))).toEqual([]);
});
