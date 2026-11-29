import { expect, test } from "@playwright/test";
import { tag } from "./helpers";

/**
 * The line over a reply that names the post it answers (rows.ts `replyTo`) is one plain line inside the pane (owner, 11-30,
 * #sw-factory-build p253: "visual bug in reply rendering (i think css is bad)"). In #vent-dev the thread of his p40 held two agents'
 * answers, and the second one's quote of p40 was 2,204 px wide in a 690 px pane: the pane scrolled sideways, which cut every post on
 * the left, and the quote showed p40's backticks and list marks. The ask below is p40's text, and its "mermaid" makes the fixture
 * member answer with a diagram, as the answer in his shot had one.
 */
const ASK = [
  "@fable auditor @vent Vent needs some cleanup: ",
  "- `ANY /llm/{wire}/{path}` runs an LLM call on the `anthropic` or `openai` wire, and the `X-Vent-Operation` header picks the targets.",
  "",
  "what's so different with LLM calls? ",
  "- refactor, modularize. theres so much files unorganized. ",
  "- tell me about the **important** classes and help me walk through the codebase with mermaid diagrams",
].join("\n");

test.use({ viewport: { width: 1512, height: 945 } });

test("the quote over a reply is one plain line cut with an ellipsis above the reply's text, and the thread pane does not scroll sideways", async ({ page }) => {
  // A test room wakes only test agents. The owner's reply in the ask's thread makes the fixture member answer the ask itself ("reply to
  // p1" sets its reply_to), so that answer is not the row under the ask and names it.
  const member = (await (await page.request.post("/api/agents", { data: { name: `quote member ${tag()}`, test: true } })).json()) as { id: string };
  const room = (await (await page.request.post("/api/rooms", { data: { kind: "channel", name: `quote-${tag()}`, members: [member.id], test: true } })).json()) as { id: string };
  const send = async (text: string, threadRoot?: string) =>
    ((await (await page.request.post(`/api/c/${room.id}/send`, { data: { text, threadRoot, requestId: crypto.randomUUID() } })).json()) as { item: { id: string } }).item.id;
  const ask = await send(ASK);
  await send(`one more mermaid flow please, as a reply to ${ask}`, ask);
  await page.addInitScript(() => localStorage.setItem("chat.sidePanelWidth", "700"));
  await page.goto(`/#/c/${room.id}?thread=${ask}`);
  const pane = page.getByTestId("thread-pane");
  const reply = pane.locator("li.row").filter({ has: page.locator(`[data-reply-to="${ask}"]`) });
  await expect(reply).toHaveCount(1, { timeout: 20_000 });
  await expect(reply.locator(".msg-text")).toContainText("The chat server sits in the middle.");

  const box = await reply.evaluate((row) => {
    const rect = (el: Element) => el.getBoundingClientRect();
    const line = row.querySelector("[data-reply-to]")!;
    const text = line.querySelector(".reply-text")!;
    const feed = row.closest(".feed")!;
    return {
      quote: { bottom: rect(line).bottom, right: rect(line).right, height: rect(line).height },
      bodyRight: rect(row.querySelector(".body")!).right,
      cut: text.scrollWidth - text.clientWidth,
      cutAs: getComputedStyle(text).textOverflow,
      textTop: rect(row.querySelector(".msg-text > :first-child")!).top,
      feed: [feed.scrollWidth, feed.clientWidth],
    };
  });
  expect.soft(box.quote.height, "the quote is one 16 px line").toBeLessThanOrEqual(18);
  expect.soft(box.quote.right, "the quote ends inside the post").toBeLessThanOrEqual(box.bodyRight + 0.5);
  expect.soft(box.cut, "the quote's text is longer than its line").toBeGreaterThan(100);
  expect.soft(box.cutAs).toBe("ellipsis");
  expect.soft(box.textTop, "the reply's text starts under the quote").toBeGreaterThanOrEqual(box.quote.bottom);
  expect.soft(box.feed[0], "the thread pane has nothing wider than itself").toBe(box.feed[1]);

  const quoted = reply.locator("[data-reply-to] .reply-text");
  await expect.soft(quoted).toHaveText(/^@fable auditor @vent Vent needs some cleanup:\s+ANY \/llm\/\{wire\}\/\{path\} runs an LLM call on the anthropic or openai wire/);
  await expect.soft(quoted).toHaveText(/tell me about the important classes/);
  await expect.soft(quoted).not.toHaveText(/[`*]|^\s*- /m);
  await page.request.patch(`/api/rooms/${room.id}`, { data: { archived: true } });
});
