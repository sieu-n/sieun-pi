import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { composerInput, conversation, open, tag } from "./helpers.ts";

/**
 * A printable key that keeps the composer's height lays out only the composer's box (p495). Before, every key laid out from the document
 * in both engines: in Chromium 11 dirty objects a key, 0.8 ms, and in WebKit the whole 1512 x 945 page, 1.3 ms, with the whole composer
 * repainted. A draft that grows a line still grows the composer.
 */

type Layout = { roots: number[]; dirty: number };

const field = (from: unknown, key: string): unknown => (typeof from === "object" && from !== null ? (from as Record<string, unknown>)[key] : undefined);

/** A trace event that is a whole Layout, with the nodes it started from and its dirty object count. */
function layoutOf(event: unknown): Layout | null {
  if (field(event, "name") !== "Layout" || field(event, "ph") !== "X") return null;
  const args = field(event, "args");
  const roots = field(field(args, "endData"), "layoutRoots");
  const dirty = field(field(args, "beginData"), "dirtyObjects");
  return { roots: Array.isArray(roots) ? roots.map((root) => Number(field(root, "nodeId"))) : [], dirty: typeof dirty === "number" ? dirty : 0 };
}

async function traceLayouts(cdp: CDPSession, run: () => Promise<void>): Promise<Layout[]> {
  const layouts: Layout[] = [];
  const onData = ({ value }: { value: object[] }) => {
    for (const event of value) {
      const layout = layoutOf(event);
      if (layout) layouts.push(layout);
    }
  };
  cdp.on("Tracing.dataCollected", onData);
  await cdp.send("Tracing.start", { transferMode: "ReportEvents", traceConfig: { includedCategories: ["devtools.timeline", "disabled-by-default-devtools.timeline"] } });
  await run();
  const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.end");
  await done;
  cdp.off("Tracing.dataCollected", onData);
  return layouts;
}

/** Whether the node a layout started from sits inside the composer. */
async function inComposer(cdp: CDPSession, nodeId: number): Promise<boolean> {
  const { object } = await cdp.send("DOM.resolveNode", { backendNodeId: nodeId });
  const { result } = await cdp.send("Runtime.callFunctionOn", {
    objectId: object.objectId!,
    functionDeclaration: "function(){const el=this.nodeType===1?this:this.parentElement;return !!el?.closest('[data-composer]')}",
    returnByValue: true,
  });
  return result.value === true;
}

async function channel(page: Page): Promise<string> {
  const room = ((await (await page.request.post("/api/rooms", { data: { kind: "channel", name: `key-layout-${tag()}`, members: [] } })).json()) as { id: string }).id;
  for (let n = 1; n <= 3; n++) await page.request.post(`/api/c/${room}/send`, { data: { text: `post ${n}`, requestId: crypto.randomUUID() } });
  return room;
}

test("a key that keeps the composer's height lays out only the composer", async ({ page }) => {
  await open(page, `#/c/${await channel(page)}`);
  const input = composerInput(conversation(page));
  await input.focus();
  await page.keyboard.type("a");
  await expect(input).toHaveText("a");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("DOM.getDocument", { depth: -1 });
  const text = " quick brown fox jumps";
  const layouts = await traceLayouts(cdp, async () => {
    await page.keyboard.type(text, { delay: 30 });
    await expect(input).toHaveText(`a${text}`);
  });
  const inside: Layout[] = [];
  for (const layout of layouts) if (layout.roots.length && (await Promise.all(layout.roots.map((root) => inComposer(cdp, root)))).every(Boolean)) inside.push(layout);
  const timerOrSocketLayouts = 2;
  expect(inside.length).toBeGreaterThan(10);
  expect(layouts.length - inside.length).toBeLessThanOrEqual(timerOrSocketLayouts);
  expect(Math.max(...inside.map((layout) => layout.dirty))).toBeLessThan(6);
});

test("the composer grows with its draft and the box keeps its caret", async ({ page }) => {
  await open(page, `#/c/${await channel(page)}`);
  await page.evaluate(() => window.addEventListener("error", (e) => ((window as unknown as { __errors: string[] }).__errors ??= []).push(e.message)));
  const composer = conversation(page).getByTestId("composer");
  const input = composerInput(conversation(page));
  await input.focus();
  await page.keyboard.type("line 1");
  const oneLine = (await composer.boundingBox())!.height;
  for (let n = 2; n <= 5; n++) {
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type(`line ${n}`);
  }
  await expect.poll(async () => (await composer.boundingBox())!.height).toBeGreaterThan(oneLine + 60);
  const [box, inputBox] = [(await composer.boundingBox())!, (await input.boundingBox())!];
  expect(inputBox.y + inputBox.height).toBeLessThan(box.y + box.height);
  for (let n = 0; n < 40; n++) await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("last line");
  const viewport = page.viewportSize()!;
  await expect.poll(async () => (await input.boundingBox())!.height).toBeLessThanOrEqual(viewport.height * 0.4 + 1);
  await expect(input.getByText("last line")).toBeInViewport();
  await page.keyboard.press(`${process.platform === "darwin" ? "Meta" : "Control"}+a`);
  await page.keyboard.press("Backspace");
  await expect.poll(async () => (await composer.boundingBox())!.height).toBeLessThan(oneLine + 1);
  expect(await page.evaluate(() => (window as unknown as { __errors?: string[] }).__errors ?? [])).toEqual([]);
});
