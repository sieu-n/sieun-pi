import { expect, test as base } from "@playwright/test";
import { archiveAgent, uniqueName } from "./helpers.ts";

/** The AgentPromptOutline and AgentPrompt fields the spec reads; the full types are in web/src/lib/api/types.ts. */
interface Outline {
  kinds: { kind: "work" | "comm" | "job"; sections: { key: string; chars: number; message?: true }[] }[];
}
interface Prompt {
  kinds: { kind: "work" | "comm" | "job"; sections: { key: string; text: number }[] }[];
  texts: string[];
}

/**
 * The spec owns its agent: other specs move a shared agent's project folder mid-run, which changes its prompt. A fixture archives it,
 * because a `finally` in the test body ran only after a test timeout had closed the request context, and its error replaced the test's own.
 */
const test = base.extend<{ agent: { id: string } }>({
  agent: async ({ request }, use) => {
    const created = await request.post("/api/agents", { data: { name: uniqueName("prompt"), test: true } });
    expect(created.ok()).toBeTruthy();
    const agent = (await created.json()) as { id: string };
    await use(agent);
    await archiveAgent(request, agent.id);
  },
});

test("the Prompt tab shows each thread kind's whole prompt with its size, folded sections, their text and copy", async ({ page, request, agent }) => {
  // A fresh server's first prompt read starts its builder, a child process (agent-prompt.ts `Builder`): that read took 13.6 s and over
  // 20.9 s at box load 184 to 439 on 11-29, where the other runs took 4 to 13 s in all. knowledge.spec.ts gives the same start 90 s.
  test.setTimeout(90_000);
  const path = `/api/agents/${encodeURIComponent(agent.id)}/prompt`;
  // A failed build answers with its reason, such as no platform role holder in the fixture (p546), and the spec prints it.
  const kinds = async () => {
    const read = await request.get(`${path}/outline`);
    expect(read.ok(), await read.text()).toBeTruthy();
    return ((await read.json()) as Outline).kinds.map((k) => k.kind);
  };
  await kinds();
  // POST /api/agents answers before the agent's DM comm thread is made: one thread list read and a pass later (app.ts `ensureComms`), 14 ms
  // alone and 343 to 1,314 ms in a folder run on 11-29, and a prompt built before it has no comm kind. Each outline read builds, so the
  // poll sees the thread once it is there.
  await expect.poll(kinds).toEqual(["work", "comm", "job"]);

  // The tab is checked against the outline the page itself read: every outline read builds again, so a read of the spec's own may be
  // another build, with other sizes, than the one the page draws.
  const outlineRead = page.waitForResponse((r) => new URL(r.url()).pathname === `${path}/outline` && r.ok());
  await page.goto(`/#/agents/${encodeURIComponent(agent.id)}?section=prompt`);
  const outline = (await (await outlineRead).json()) as Outline;
  expect(outline.kinds.map((k) => k.kind)).toEqual(["work", "comm", "job"]);
  const panel = page.getByTestId("agent-config").getByRole("tabpanel");
  for (const kind of outline.kinds) {
    const block = panel.locator(`section[data-kind="${kind.kind}"]`);
    const size = kind.sections.reduce((n, s) => n + s.chars, 0);
    await expect(block.locator(".kind-head")).toContainText(`${size.toLocaleString("en-US")} characters`);
    await expect(block.getByRole("button", { name: /^Copy the .* prompt$/ })).toBeVisible();
    // Each group (Prime's prompt, what pi-host adds, a root's digest) holds at most 6 sections, so every row shows with no Show all.
    await expect(block.locator("li.section")).toHaveCount(kind.sections.length);
  }

  // A section opens to its text and source, and a root's digest says it goes in before each turn.
  const work = panel.locator('section[data-kind="work"]');
  const first = outline.kinds[0]!.sections[0]!;
  await work.locator(`li.section[data-key="${first.key}"]`).getByRole("button", { expanded: false }).click();
  // The whole answer is the newest build's, read with no new build (agent-prompt.ts `agentPromptAnswer`), so it holds the text the page reads.
  const texts = (await (await request.get(path)).json()) as Prompt;
  await expect(work.locator(`li.section[data-key="${first.key}"] pre`)).toContainText(texts.texts[texts.kinds[0]!.sections[0]!.text]!.slice(0, 60));
  const digest = outline.kinds[0]!.sections.find((s) => s.key === "harness");
  if (digest?.message) {
    await expect(work.locator('p[data-group="turn"]')).toHaveText("Sent as a message before each turn's input");
    await expect(work.locator('li.section[data-key="harness"]')).toBeVisible();
  }
  await expect(panel.getByText(/^Built by pi-host /)).toBeVisible();
});
