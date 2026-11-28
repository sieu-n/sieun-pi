import { expect, test, type Page, type Route } from "@playwright/test";
import { open as openRoom, row, tag } from "../channel/helpers.ts";

/**
 * The wiki pane edits a page in place, lists the posts that shared it, and turns a link to a page the wiki lacks into a search or a new
 * page (lib/shell/wiki-page.ts). A post's card for a missing page says so before it is opened (lib/ui/LinkCards.svelte). The wiki is mocked
 * per test, so no spec writes to the real wiki.
 */
const PATH = "sessions/2026/11/22/edit-me.html";
const MISSING = "sessions/2026/11/22/not-written-yet";
const RAW = `<!--wiki\n{"title":"Edit me"}\n-->\n<h1>Edit me</h1>\n<p>First line of the page.</p>\n`;

/**
 * How long after its load event the mocked page hydrates. The wiki app hydrates after its frame's load event too: on 11-29 load came at
 * 19 ms, the "Shared in" card at 36 ms and the hydration at 42 ms, which ended on the card and drew the page again without it.
 */
const HYDRATES_AFTER_MS = 300;
/** The wiki app's hydration, as far as the pane can tell: a node the server did not send ends it, and the app draws the page again. */
const HYDRATE = `addEventListener("load", () => setTimeout(() => {
  const added = [...document.querySelectorAll("[data-chat-shared], [contenteditable]")];
  if (added.length) console.warn("https://svelte.dev/e/hydration_mismatch");
  for (const node of added) node.matches("[data-chat-shared]") ? node.remove() : node.removeAttribute("contenteditable");
  document.documentElement.dataset.hydrated = "";
}, ${HYDRATES_AFTER_MS}));`;

const page = (title: string, prose: string) => `<!doctype html><html><head><title>${title} · llm-wiki</title><script>${HYDRATE}</script></head><body><div class="body"><article class="page">
<header class="page-head"><h1>${title}</h1></header><div class="page-grid"><div class="prose">${prose}</div>
<aside class="rail"><section class="rail-card"><h2>Backlinks <span class="badge">0</span></h2><p class="muted small">No pages link here yet.</p></section></aside>
</div></article></div></body></html>`;

type Wiki = { stored: Map<string, string>; trash: Map<string, string>; writes: { method: string; path: string; body: Record<string, unknown> }[]; version: number };

/** A wiki of `stored` pages behind /wiki: the page view, `?format=html`, the md head with its version, and PUT and POST writes. */
async function mockWiki(p: Page, stored: Record<string, string>): Promise<Wiki> {
  const wiki: Wiki = { stored: new Map(Object.entries(stored)), trash: new Map(), writes: [], version: 3 };
  await p.route((url) => url.pathname.startsWith("/wiki/"), async (route: Route) => {
    const url = new URL(route.request().url());
    const path = decodeURIComponent(url.pathname.replace(/^\/wiki\//, ""));
    const method = route.request().method();
    if (path.startsWith("api/agent/")) {
      const verb = path.slice("api/agent/".length);
      const body = method === "DELETE" ? Object.fromEntries(url.searchParams) : (route.request().postDataJSON() as Record<string, unknown>);
      wiki.writes.push({ method: `${method} ${verb}`, path: String(body.path), body });
      const from = String(body.path);
      if (verb === "page" && method === "DELETE") {
        wiki.trash.set(from, wiki.stored.get(from)!);
        wiki.stored.delete(from);
      } else if (verb === "restore") {
        wiki.stored.set(from, wiki.trash.get(from)!);
      } else if (verb === "move") {
        const to = String(body.to);
        if (wiki.stored.has(to) && !wiki.stored.get(to)!.includes(`"moved_to":"${from}"`)) return route.fulfill({ status: 409, json: { error: `${to} exists; pick another path` } });
        const undo = wiki.stored.has(to);
        wiki.stored.set(to, wiki.stored.get(from)!);
        if (undo) wiki.stored.delete(from);
        else wiki.stored.set(from, `<!--wiki\n{"title":"Edit me","moved_to":"${to}"}\n-->\n<h1>Edit me</h1>\n`);
      }
      return route.fulfill({ json: { path: from, version: (wiki.version += 1) } });
    }
    const found = wiki.stored.get(path) ?? wiki.stored.get(`${path}.html`);
    if (method === "PUT" || method === "POST") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      wiki.writes.push({ method, path, body });
      wiki.stored.set(path, String(body.content));
      wiki.version += 1;
      return route.fulfill({ status: method === "POST" ? 201 : 200, json: { path, version: wiki.version, changed: true } });
    }
    const format = url.searchParams.get("format");
    if (found === undefined) return route.fulfill(format ? { status: 404, json: { error: "Page not found" } } : { status: 404, contentType: "text/html", body: "<!doctype html><html><head><title>404 · llm-wiki</title></head><body><h1>404</h1><a href='/'>Back to home</a></body></html>" });
    if (format === "html") return route.fulfill({ contentType: "text/html", body: found });
    if (format === "md") return route.fulfill({ contentType: "text/markdown", body: `---\npath: "${path}"\nversion: ${wiki.version}\ntitle: "Edit me"\n---\n` });
    const title = /<h1>(.*?)<\/h1>/.exec(found)?.[1] ?? "Page";
    return route.fulfill({ contentType: "text/html", body: page(title, found.replace(/^<!--wiki[\s\S]*?-->\s*/, "").replace(/<h1>.*?<\/h1>/, "")) });
  });
  await p.route("**/api/pages/shared?*", (route) => route.fulfill({ json: [{ room: "ch_general", post: "p1", author: "owner", at: Date.now() - 60_000, snippet: "the plan is on the edit me page" }] }));
  return wiki;
}

async function openPage(p: Page, path: string) {
  await p.goto(`/#/c/ch_general?view=${encodeURIComponent(`wiki:${path}`)}`);
  const pane = p.getByTestId("side-panel").filter({ has: p.getByTestId("artifact-viewer") });
  await expect(pane).toBeVisible({ timeout: 15_000 });
  // A page the wiki holds is ready for a click once its app has hydrated.
  if (path !== MISSING) await expect(pane.locator("iframe.wiki-frame").contentFrame().locator("html[data-hydrated]")).toBeAttached();
  return pane;
}

test("Edit turns the page editable in the pane, Save stores it with its base version, and Undo writes the page as it was", async ({ page: p }) => {
  const wiki = await mockWiki(p, { [PATH]: RAW });
  const pane = await openPage(p, PATH);
  const frame = pane.locator("iframe.wiki-frame").contentFrame();
  await expect(frame.locator(".prose")).toContainText("First line of the page.");
  await pane.locator("[data-wiki-edit]").click();
  const prose = frame.locator(".prose[contenteditable=true]");
  await expect(prose.locator("h1")).toHaveText("Edit me");
  await expect(pane.locator("[data-wiki-save]")).toBeDisabled();
  await prose.locator("p").click();
  await p.keyboard.press("End");
  await p.keyboard.type(" Added in place.");
  await expect(pane.locator("[data-wiki-save]")).toBeEnabled();
  await p.keyboard.press("ControlOrMeta+s");
  await expect.poll(() => wiki.writes.length).toBe(1);
  expect(wiki.writes[0]).toMatchObject({ method: "PUT", path: PATH, body: { baseVersion: 3 } });
  expect(String(wiki.writes[0]!.body.content)).toContain("First line of the page. Added in place.");
  expect(String(wiki.writes[0]!.body.content)).toMatch(/^<!--wiki\n\{"title":"Edit me"\}\n-->\n<h1>Edit me<\/h1>/);
  await expect(frame.locator(".prose")).not.toHaveAttribute("contenteditable", "true");
  await expect(frame.locator(".prose")).toContainText("Added in place.");
  const toast = p.getByRole("region", { name: "Notifications" }).locator(".toast").filter({ hasText: "Page saved" });
  await toast.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => wiki.writes.length).toBe(2);
  expect(wiki.writes[1]!.body).toMatchObject({ content: RAW, baseVersion: 4 });
  await expect(frame.locator(".prose")).not.toContainText("Added in place.");
});

test("a page with an entity-encoded javascript: link edits in the wiki's own editor, and a page that only names javascript: edits in place", async ({ page: p }) => {
  const words = `<!--wiki\n{"title":"Edit me"}\n-->\n<h1>Edit me</h1>\n<p>A javascript: link runs script.</p>\n`;
  const encoded = `<!--wiki\n{"title":"Edit me"}\n-->\n<h1>Edit me</h1>\n<p><a href="jav&#x61;script:alert(1)">Open</a></p>\n`;
  await mockWiki(p, { [PATH]: encoded, "sessions/2026/11/22/words.html": words });
  let pane = await openPage(p, PATH);
  await pane.locator("[data-wiki-edit]").click();
  await expect(p.getByText("This page runs scripts, so it edits in the wiki's own editor")).toBeVisible();
  await expect(pane.locator("iframe.wiki-frame").contentFrame().locator(".prose")).not.toHaveAttribute("contenteditable", "true");
  pane = await openPage(p, "sessions/2026/11/22/words.html");
  await pane.locator("[data-wiki-edit]").click();
  await expect(pane.locator("iframe.wiki-frame").contentFrame().locator(".prose")).toHaveAttribute("contenteditable", "true");
});

test("a new first heading renames the page, and Esc in an unchanged edit leaves it without a write", async ({ page: p }) => {
  const wiki = await mockWiki(p, { [PATH]: RAW });
  const pane = await openPage(p, PATH);
  const frame = pane.locator("iframe.wiki-frame").contentFrame();
  await pane.locator("[data-wiki-edit]").click();
  const prose = frame.locator(".prose[contenteditable=true]");
  await prose.locator("h1").click();
  await p.keyboard.press("Escape");
  await expect(frame.locator(".prose")).not.toHaveAttribute("contenteditable", "true");
  expect(wiki.writes).toHaveLength(0);
  await expect(pane).toBeVisible();
  await pane.locator("[data-wiki-edit]").click();
  await frame.locator(".prose[contenteditable=true] h1").click();
  await p.keyboard.press("End");
  await p.keyboard.type(" again");
  await pane.locator("[data-wiki-save]").click();
  await expect.poll(() => wiki.writes.length).toBe(1);
  expect(String(wiki.writes[0]!.body.content)).toMatch(/^<!--wiki\n\{"title":"Edit me again"\}\n-->\n<h1>Edit me again<\/h1>/);
  await expect(pane.locator(".wiki-title")).toHaveText("Edit me again");
});

test("the page's side rail lists the posts that shared it once the wiki app has hydrated, and a row opens that post", async ({ page: p }) => {
  const warnings: string[] = [];
  p.on("console", (message) => { if (message.type() === "warning") warnings.push(message.text()); });
  await mockWiki(p, { [PATH]: RAW });
  const pane = await openPage(p, PATH);
  const card = pane.locator("iframe.wiki-frame").contentFrame().locator("[data-chat-shared]");
  await expect(card.locator("h2")).toHaveText("Shared in 1");
  expect(warnings.filter((text) => text.includes("hydration_mismatch"))).toEqual([]);
  await expect(card.locator("a")).toContainText("#general · You");
  await expect(card.locator("a")).toContainText("the plan is on the edit me page");
  await card.locator("a").click();
  await expect(p).toHaveURL(/#\/c\/ch_general\?m=p1/);
});

test("a page the wiki lacks offers a search by its name and Create page, which writes it and opens it for editing", async ({ page: p }) => {
  const wiki = await mockWiki(p, { [PATH]: RAW });
  const pane = await openPage(p, MISSING);
  const missing = pane.locator("[data-wiki-missing]");
  await expect(missing).toContainText("This page doesn't exist");
  await expect(pane.locator("[data-wiki-edit]")).toHaveCount(0);
  await missing.getByRole("button", { name: /Search for/ }).click();
  const field = p.locator("[data-search-palette] input");
  await expect(field).toHaveValue("Not written yet");
  while (await field.isVisible()) await p.keyboard.press("Escape");
  await missing.getByRole("button", { name: "Create page" }).click();
  await expect.poll(() => wiki.writes.length).toBe(1);
  expect(wiki.writes[0]).toMatchObject({ method: "POST", path: `${MISSING}.html` });
  const frame = pane.locator("iframe.wiki-frame").contentFrame();
  await expect(frame.locator(".prose[contenteditable=true] h1")).toHaveText("Not written yet");
  await p.keyboard.type("First words");
  await expect(frame.locator(".prose[contenteditable=true] p")).toHaveText("First words");
  await expect(missing).toHaveCount(0);
});

test("a post's card for a wiki page that does not exist reads Page not found before it is opened", async ({ page: p, request }) => {
  await p.route((url) => url.pathname.startsWith("/wiki/"), (route) => {
    const url = new URL(route.request().url());
    return url.pathname.includes("gone-page")
      ? route.fulfill({ status: 404, json: { error: "Page not found" } })
      : route.fulfill({ contentType: "text/markdown", body: `---\ntitle: "Real page"\nsummary: "It exists."\n---\n` });
  });
  const text = `cards ${tag()}: wiki:sessions/2026/11/22/real-page.html and wiki:sessions/2026/11/22/gone-page.html`;
  const id = ((await (await request.post("/api/c/dm_vent/send", { data: { text, requestId: crypto.randomUUID() } })).json()) as { item: { id: string } }).item.id;
  await openRoom(p, "#/c/dm_vent");
  const cards = row(p, id).locator("[data-wiki-card]");
  await expect(cards).toHaveCount(2, { timeout: 15_000 });
  await expect(cards.nth(0)).toContainText("Real page");
  await expect(cards.nth(0)).not.toHaveClass(/missing/);
  await expect(cards.nth(1)).toHaveClass(/missing/);
  await expect(cards.nth(1)).toContainText("Page not found");
  await expect(cards.nth(1)).toContainText("Nothing is at sessions/2026/11/22/gone-page.html");
});

test("Delete page in the pane's menu removes the page, and Undo in the toast restores it", async ({ page: p }) => {
  const wiki = await mockWiki(p, { [PATH]: RAW });
  const pane = await openPage(p, PATH);
  const frame = pane.locator("iframe.wiki-frame").contentFrame();
  await expect(frame.locator(".prose")).toContainText("First line of the page.");
  await pane.locator("[data-wiki-more]").click();
  await p.getByRole("menuitem", { name: "Delete page" }).click();
  await expect.poll(() => wiki.writes.map((w) => w.method)).toEqual(["DELETE page"]);
  expect(wiki.writes[0]!.body).toMatchObject({ path: PATH, author: "owner", baseVersion: "3" });
  await expect(pane.locator("[data-wiki-missing]")).toContainText("This page doesn't exist");
  const toast = p.getByRole("region", { name: "Notifications" }).locator(".toast").filter({ hasText: "Deleted Edit me" });
  await toast.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => wiki.writes.map((w) => w.method)).toEqual(["DELETE page", "POST restore"]);
  await expect(frame.locator(".prose")).toContainText("First line of the page.");
});

test("Move in the pane's menu moves the page to a typed path, the pane follows it, and Undo moves it back", async ({ page: p }) => {
  const wiki = await mockWiki(p, { [PATH]: RAW });
  const pane = await openPage(p, PATH);
  await expect(pane.locator("iframe.wiki-frame").contentFrame().locator(".prose")).toContainText("First line of the page.");
  await pane.locator("[data-wiki-more]").click();
  await p.getByRole("menuitem", { name: "Move…" }).click();
  const field = p.getByLabel("Path");
  await expect(field).toHaveValue(PATH);
  await field.fill("sessions/2026/11/22/moved-here");
  await p.keyboard.press("Enter");
  await expect.poll(() => wiki.writes.map((w) => w.method)).toEqual(["POST move"]);
  expect(wiki.writes[0]!.body).toMatchObject({ path: PATH, to: "sessions/2026/11/22/moved-here.html", author: "owner" });
  await expect(p).toHaveURL(/moved-here\.html/);
  const toast = p.getByRole("region", { name: "Notifications" }).locator(".toast").filter({ hasText: "Moved to" });
  await toast.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => wiki.writes.map((w) => w.method)).toEqual(["POST move", "POST move"]);
  expect(wiki.writes[1]!.body).toMatchObject({ path: "sessions/2026/11/22/moved-here.html", to: PATH });
  await expect(p).toHaveURL(new RegExp(encodeURIComponent(PATH).replace(/%2F/g, "(%2F|/)")));
});
