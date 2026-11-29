import { expect, test } from "@playwright/test";
import { tag } from "./helpers";

/**
 * A diagram wider than its post scrolls sideways inside its block (lib/ui/mermaid.ts keeps it at 0.8 of its drawn width or more, so its
 * labels stay readable), and its cut edge fades as a table's and a code block's do (wide-table.spec.ts). On 11-30 the diagram of
 * #vent-dev p42, the flow below, was cut hard at the right edge of its block in a 690 px thread pane, through its last two boxes, with
 * nothing to say more lay to the right (seen beside the reply quote of #sw-factory-build p253).
 */
const FLOW = [
  "```mermaid",
  "flowchart LR",
  '  a("/llm/openai/...") --> op{"operation lookup"}',
  '  b("/resend/...") --> pipe("one pipeline")',
  "  op --> pipe",
  '  pipe --> rule{"LLM retry rule"}',
  '  rule --> cp("CLIProxy")',
  '  pipe --> rs("Resend")',
  "```",
].join("\n");

test.use({ viewport: { width: 1512, height: 945 } });

test("a diagram wider than a thread pane scrolls inside its block and fades at its cut edge until the scroll reaches the end", async ({ page }) => {
  const room = (await (await page.request.post("/api/rooms", { data: { kind: "channel", name: `wide-diagram-${tag()}` } })).json()) as { id: string };
  const send = async (text: string, threadRoot?: string) =>
    ((await (await page.request.post(`/api/c/${room.id}/send`, { data: { text, threadRoot, requestId: crypto.randomUUID() } })).json()) as { item: { id: string } }).item.id;
  const root = await send("How does an LLM call run?");
  await send(`One pipeline runs both.\n\n${FLOW}`, root);
  await page.addInitScript(() => localStorage.setItem("chat.sidePanelWidth", "700"));
  await page.goto(`/#/c/${room.id}?thread=${root}`);
  const pane = page.getByTestId("thread-pane");
  const view = pane.locator(".diagram-slot .mermaid-view");
  await expect(view.locator("svg")).toBeVisible({ timeout: 20_000 });

  const read = () => view.evaluate((el) => {
    const feed = el.closest(".feed")!;
    const style = getComputedStyle(el);
    return {
      sideways: el.scrollWidth - el.clientWidth,
      fade: parseFloat(style.getPropertyValue("--scroll-end-fade")),
      mask: style.maskImage,
      feed: [feed.scrollWidth, feed.clientWidth],
    };
  });
  const cut = await read();
  expect(cut.sideways, "the diagram scrolls inside its block").toBeGreaterThan(40);
  expect.soft(cut.feed[0], "the thread pane has nothing wider than itself").toBe(cut.feed[1]);
  expect.soft(cut.mask, "the block's cut edge has the fade mask").toMatch(/linear-gradient\(to left/);
  expect.soft(cut.fade, "the cut edge fades while more lies to the right").toBeGreaterThan(20);
  await view.evaluate((el) => (el.scrollLeft = el.scrollWidth));
  await expect.poll(async () => (await read()).fade, "no fade once the scroll reaches the end").toBe(0);
  await page.request.patch(`/api/rooms/${room.id}`, { data: { archived: true } });
});
