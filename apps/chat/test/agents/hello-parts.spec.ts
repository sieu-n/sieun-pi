import { expect, test } from "@playwright/test";
import { fakeLive } from "../fake-live.ts";
import { listJobs, openAgents, type Agent } from "./helpers.ts";

/**
 * A big hello goes over the socket as the hello and `list_part` messages (server/app.ts `helloMessages`), because a browser builds each
 * message's string in one task: on 11-25 the 2.5 MB cold hello of live :5184 held the page 528 to 697 ms at CPU rate 1. This proxy splits
 * the fixture's whole hello into one part per item and puts the working jobs in the last parts, so a page that takes the lists before the
 * last part shows a card's working count short.
 *
 * A card's total is its agent's `jobCount` (server/threads.ts `withJobCount`) and its working count comes from the job list
 * (pages/agents/agents-model.ts `jobCounts`).
 */
type Row = { id: string; archived?: boolean; status?: string; agent?: { id: string } };
type Json = Record<string, unknown> & { type: string; agents?: (Pick<Agent, "id" | "name"> & { jobCount?: number })[]; jobs?: Row[]; conversations?: Json[]; parts?: number };
type Cards = { id: string; name: string; jobs: number; working: number }[];

test("a hello sent in parts shows each card's whole job count once its last part comes", async ({ page, request }) => {
  const listed = await listJobs(request);
  test.skip(!listed.some((job) => job.agent && job.status === "working"), "needs a working job of an agent");
  // The proxy runs in the page (test/fake-live.ts). A fresh page's hello is a first cut (server/hello-lists.ts `firstCut`); `whole` turns
  // it into one whole hello, which the proxy splits into parts.
  await fakeLive(page, {
    whole: true,
    fromServer: (raw, socket) => {
      let text = raw;
      const event = JSON.parse(text) as Json;
      // The proxy plays the job list from the hello on: a job another spec starts or ends meanwhile would change a card's count.
      if (event.type === "job" || event.type === "job_removed") return null;
      // An `agent` event brings an agent's `jobCount` again when a job comes, such as the fixture's board check-in job "check-in Vent
      // 18:27" in a run on 12-05; the proxy keeps the hello's count.
      const counts = socket.state.counts as Record<string, number> | undefined;
      if (event.type === "agent" && counts) {
        const agent = event.agent as { id: string; jobCount?: number };
        text = agent.id in counts ? JSON.stringify({ ...event, agent: { ...agent, jobCount: counts[agent.id] } }) : text;
      }
      if (event.type !== "hello" || event.parts) return text;
      const jobsOf = (id: string) => event.jobs!.filter((job) => !job.archived && job.agent?.id === id);
      const working = (job: Row) => job.status === "working";
      socket.state.counts = Object.fromEntries(event.agents!.flatMap((agent) => (agent.jobCount === undefined ? [] : [[agent.id, agent.jobCount]])));
      // The agents of the newest hello the page got, each with the counts its card shows; the test reads them from the page.
      (window as unknown as { helloPartsCards?: Cards }).helloPartsCards = event.agents!.map((agent) => ({
        id: agent.id, name: agent.name, jobs: agent.jobCount ?? jobsOf(agent.id).length, working: jobsOf(agent.id).filter(working).length,
      }));
      const parts = [
        ...event.jobs!.filter((job) => !working(job)).map((job) => ({ jobs: [job], conversations: [] })),
        ...event.conversations!.map((c) => ({ jobs: [], conversations: [c] })),
        ...event.jobs!.filter(working).map((job) => ({ jobs: [job], conversations: [] })),
      ];
      const [first, ...rest] = parts;
      return [JSON.stringify({ ...event, ...first, parts: rest.length }), ...rest.map((part) => JSON.stringify({ type: "list_part", ...part }))];
    },
  });
  /** The agents of the newest hello the page got, each with the count line its card shows, read in one call. */
  const read = () => page.evaluate(() => {
    const cards = (window as unknown as { helloPartsCards?: Cards }).helloPartsCards ?? [];
    return cards.map((agent) => {
      const cell = document.querySelector(`[role="gridcell"][data-agent-id="${CSS.escape(agent.id)}"]`);
      return { ...agent, shown: [...(cell?.querySelectorAll("[data-jobs]") ?? [])].map((one) => one.textContent ?? "") };
    });
  });
  /** A card's count line, such as "3 jobs, 1 working" (agents-model.ts `jobsLabel`). */
  const line = (jobs: number, working: number) => `${jobs} ${jobs === 1 ? "job" : "jobs"}${working ? `, ${working} working` : ""}`;
  await openAgents(page);
  // Other specs add and archive agents of their own while this one runs, so the grid's count is no steady number: 7 cards against the 6
  // listed in 4 of 5 folder runs on 11-30. The cards this test reads are the hello's agents with jobs.
  await expect.poll(async () => {
    const cards = (await read()).filter((agent) => agent.jobs);
    if (!cards.some((agent) => agent.working)) return ["no hello with a working job yet"];
    return cards.filter((agent) => agent.shown.join(" | ") !== line(agent.jobs, agent.working))
      .map((agent) => `${agent.name}: ${agent.shown.join(" | ") || "no count"}, not ${line(agent.jobs, agent.working)}`);
  }).toEqual([]);
});
