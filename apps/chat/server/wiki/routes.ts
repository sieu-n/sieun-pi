/**
 * The `/wiki` surface of this server (contract item 6, ~/work/wiki-to-sieun-pi/contract.md):
 *   GET    /wiki/<path>                the rendered page, from the engine's page view
 *   GET    /wiki/<path>?format=md      markdown made with Turndown from the stored HTML (also `Accept: text/markdown`); `section`, `lines` pass on
 *   GET    /wiki/<path>?format=html    the stored HTML (`format=raw` answers it as text/plain)
 *   PUT    /wiki/<path>                create or replace: an HTML body, a markdown body (`text/markdown` or `?format=md`) or JSON {content, ...}
 *   POST   /wiki/<path>                create, 409 when the page exists
 *   PATCH  /wiki/<path>                JSON {edits, summary?, baseVersion?}, the engine's edits
 *   any    /wiki/<engine route>        passes through to the engine (UI, assets, raw files, the agent API)
 * and the job workspace routes, `/api/c/:id/workspace[/events|/close]` (workspaces.ts).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { App } from "../app.ts";
import { WikiEngine, encodePath, type EngineAnswer } from "./engine.ts";
import { callerOf } from "./identity.ts";
import { fromMarkdown, splitPage, toMarkdown } from "./markdown.ts";
import { fencedAgent } from "../fence-guard.ts";
import { engineRoute, FENCED_ROUTES, llmsHead, namedPage, ownReach, pruned, readFence, writeRefusal, type Hidden, type OwnReach, type ReadFence } from "./reach.ts";
import { answer, readJsonBody, readText, send, WikiBodyError } from "./reply.ts";
import { serveWorkspace, WORKSPACE_ROUTE } from "./workspaces.ts";

/** Files the page view renders; any other file in a content space is served as its bytes. */
const PAGE_FILE = /\.(html?|mdx?|txt|ya?ml|json)$/i;

/** Handles `/wiki` and `/wiki/*` and the workspace routes; false for every other path. */
export async function serveWiki(app: App, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const path = url.pathname;
  const engine = new WikiEngine(app.config.wikiEngine);
  try {
    if (WORKSPACE_ROUTE.test(path)) {
      await serveWorkspace(app, engine, req, res, path);
      return true;
    }
    if (path !== "/wiki" && !path.startsWith("/wiki/")) return false;
    const rest = decodeURIComponent(path.slice("/wiki/".length));
    const reading = req.method === "GET" || req.method === "HEAD";
    const tester = await testAgentOf(app, req);
    const own = tester === undefined ? undefined : ownReach(tester, engine.config.spaces);
    const fence = reading && !own ? readFence(app, await callerOf(app, req)) : undefined;
    if (!engine.isContent(rest)) {
      if (own && rest === "api/agent/verify" && req.method === "POST") {
        const body = readJsonBody(await readText(req));
        if (typeof body.path === "string" && !own.open(body.path)) send(res, 404, { error: NOT_FOUND });
        else answer(res, await engine.call("POST", "/api/agent/verify", body));
        return true;
      }
      if (own && (reading || req.method === "OPTIONS")) {
        await readOwn(engine, req, res, rest, `${path.slice("/wiki".length) || "/"}${url.search}`, url.searchParams, own);
        return true;
      }
      if (!reading && rest.startsWith("api/agent/")) {
        const refused = writeRefusal(await callerOf(app, req), rest);
        if (refused) {
          send(res, 403, { error: refused });
          return true;
        }
      }
      const enginePath = `${path.slice("/wiki".length) || "/"}${url.search}`;
      if (fence) await readFenced(engine, req, res, rest, enginePath, url.searchParams, fence);
      else await engine.proxy(req, res, enginePath);
      return true;
    }
    if (own && reading ? !own.open(rest) : fence?.named(rest)) send(res, 404, { error: NOT_FOUND });
    else if (reading) await read(engine, req, res, rest, url.searchParams, !own);
    else if (req.method === "PUT" || req.method === "POST") await write(app, engine, req, res, rest, url.searchParams, req.method);
    else if (req.method === "PATCH") await patch(app, engine, req, res, rest, url.searchParams);
    else send(res, 405, { error: `${req.method} /wiki/<path> is not a verb here; use GET, PUT, POST or PATCH.` });
  } catch (error) {
    if (res.headersSent) {
      res.end();
      return true;
    }
    if (error instanceof WikiBodyError) send(res, 400, { error: error.message });
    else send(res, 502, { error: `The wiki engine at ${engine.config.origin} did not answer: ${error instanceof Error ? error.message : String(error)}` });
  }
  return true;
}

function wantsFormat(req: IncomingMessage, query: URLSearchParams): "page" | "md" | "html" | "raw" {
  const format = query.get("format");
  if (format === "md" || format === "markdown") return "md";
  if (format === "html" || format === "raw") return format;
  return /\btext\/markdown\b/.test(String(req.headers.accept ?? "")) ? "md" : "page";
}

/**
 * The test agent a call comes from, by its slug: the agent pi-host's chat proxy stamps on a fenced call (fence-guard.ts), else the agent of
 * the conversation the call names. Undefined for a real agent's call and the owner's.
 */
async function testAgentOf(app: App, req: IncomingMessage): Promise<string | undefined> {
  const stamped = fencedAgent(req.headers);
  if (stamped) {
    const record = app.agents.record(stamped);
    return record?.test ? record.slug : undefined;
  }
  const caller = await callerOf(app, req);
  return caller.known === true && caller.agent.test === true ? caller.agent.slug : undefined;
}

/** `pageView` false answers a page's view with its markdown, since the view's layout carries the whole folder rail (reach.ts `FENCED_ROUTES`). */
async function read(engine: WikiEngine, req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams, pageView: boolean): Promise<void> {
  const view = PAGE_FILE.test(path) || !/\.[^/]+$/.test(path) ? "page" : "raw";
  const asked = wantsFormat(req, query);
  const format = asked === "page" && view === "page" && !pageView ? "md" : asked;
  if (format === "page") {
    const search = new URLSearchParams(query);
    search.delete("format");
    await engine.proxy(req, res, `/${view}/${encodePath(path)}${search.size ? `?${search}` : ""}`);
    return;
  }
  if (format === "html" || format === "raw") {
    const response = await fetch(engine.url(`/raw/${encodePath(path)}`));
    if (!response.ok) return send(res, response.status, { error: `No page ${path}.` });
    const type = format === "html" ? "text/html; charset=utf-8" : "text/plain; charset=utf-8";
    res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
    res.end(await response.text());
    return;
  }
  const search = new URLSearchParams({ path });
  for (const key of ["section", "lines"]) if (query.get(key)) search.set(key, query.get(key)!);
  const got = await engine.call("GET", `/api/agent/page?${search}`);
  if (got.status !== 200 || !got.body || typeof got.body !== "object") return answer(res, got);
  const page = got.body as Record<string, unknown> & { content: string; version: number };
  const extra: Record<string, unknown> = { path, version: page.version, ...(query.get("section") ? { section: query.get("section") } : {}) };
  if (!splitPage(page.content).meta) for (const key of ["title", "description", "kind", "status", "updated"]) extra[key] = page[key];
  const markdown = /\.html?$/i.test(path) ? toMarkdown(page.content, extra) : toMarkdown("", extra).trimEnd() + "\n\n" + page.content;
  res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" });
  res.end(markdown);
}

/** The engine's own answer to a page it does not have, which a hidden page gets too. */
const NOT_FOUND = "Page not found";

/**
 * An engine route read by a fenced caller (reach.ts): a route that names a page the caller may not read answers as a missing page, an
 * agent API answer and llms.txt come back without the hidden rows, and any other route passes through.
 */
async function readFenced(engine: WikiEngine, req: IncomingMessage, res: ServerResponse, rest: string, enginePath: string, query: URLSearchParams, fence: ReadFence): Promise<void> {
  if (namedPage(rest, query).some(fence.named)) return send(res, 404, { error: NOT_FOUND });
  if (rest.startsWith("api/agent/")) return answer(res, await fencedList(engine, req.method ?? "GET", engineRoute(rest), enginePath, fence.listed));
  if (/^llms(?:-full)?\.txt$/.test(rest)) {
    const response = await fetch(engine.url(enginePath));
    const { lines, pages } = llmsHead(await response.text(), fence.listed);
    if (rest === "llms-full.txt") {
      for (const page of pages) {
        const raw = await fetch(engine.url(`/raw/${encodePath(page)}`));
        lines.push("", `## ${page}`, "", raw.ok ? (await raw.text()).slice(0, 4_000).trim() : "");
      }
    }
    res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(`${lines.join("\n")}\n`);
    return;
  }
  await engine.proxy(req, res, enginePath);
}

/**
 * An engine route read by a test agent (reach.ts `ownReach`): a route `FENCED_ROUTES` does not prune, or one that names a page outside its
 * reach, answers as a missing page, and an agent API answer comes back with only the rows of pages in its reach.
 */
async function readOwn(engine: WikiEngine, req: IncomingMessage, res: ServerResponse, rest: string, enginePath: string, query: URLSearchParams, own: OwnReach): Promise<void> {
  const route = engineRoute(rest);
  if (FENCED_ROUTES[route] !== "pruned" || namedPage(rest, query).some(path => !own.open(path))) return send(res, 404, { error: NOT_FOUND });
  if (route.startsWith("api/agent/")) return answer(res, await fencedList(engine, req.method ?? "GET", route, enginePath, own.closed));
  await engine.proxy(req, res, enginePath);
}

/** The query parameter that cuts each list verb's rows short: the engine applies it before the fence takes rows out. */
const ROW_CUTS: Record<string, string> = { "api/agent/search": "limit", "api/agent/find": "limit", "api/agent/recent": "limit", "api/agent/grep": "max" };

/**
 * An agent API answer without the rows that name a hidden page. A list cut short by `limit` or `max` holds that many of the rows the reader
 * may see, and its `count` counts only them: the engine is asked for four times as many rows until enough are left or it has no more.
 * Until 12-03 the engine's cut came first, so a test agent's search with limit=1 answered count 0 when a page outside its reach ranked first.
 */
async function fencedList(engine: WikiEngine, method: string, route: string, enginePath: string, hidden: Hidden): Promise<EngineAnswer> {
  const cut = ROW_CUTS[route];
  const url = new URL(enginePath, "http://engine");
  const want = cut ? Number(url.searchParams.get(cut)) : NaN;
  const capped = cut !== undefined && Number.isInteger(want) && want > 0;
  for (let ask = want; ; ask *= 4) {
    if (capped) url.searchParams.set(cut, String(ask));
    const got = await engine.call(method, `${url.pathname}${url.search}`);
    if (typeof got.body === "string") return got;
    const body = pruned(got.body, hidden) as { results?: unknown; count?: unknown };
    const rows = (got.body as { results?: unknown }).results;
    const kept = body.results;
    if (!capped || !Array.isArray(rows) || !Array.isArray(kept)) return { status: got.status, body };
    if (kept.length < want && rows.length >= ask) continue;
    body.results = kept.slice(0, want);
    if (typeof body.count === "number") body.count = Math.min(kept.length, want);
    return { status: got.status, body };
  }
}

const num = (value: unknown): number | undefined => (value === undefined || value === null || value === "" ? undefined : Number(value));

async function write(app: App, engine: WikiEngine, req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams, method: "PUT" | "POST"): Promise<void> {
  const text = await readText(req);
  const type = String(req.headers["content-type"] ?? "");
  const json = type.startsWith("application/json") ? readJsonBody(text) : {};
  let content = type.startsWith("application/json") ? json.content : text;
  if (typeof content !== "string") throw new WikiBodyError("A page write sends the page as the body, or JSON with content, a string.");
  let baseVersion = num(json.baseVersion ?? query.get("baseVersion"));
  const markdown = query.get("format") === "md" || json.format === "md" || type.startsWith("text/markdown");
  if (markdown && /\.html?$/i.test(path)) {
    const converted = fromMarkdown(content);
    content = converted.content;
    baseVersion ??= converted.baseVersion;
  }
  const caller = await callerOf(app, req);
  const refused = writeRefusal(caller, path);
  if (refused) return send(res, 403, { error: refused });
  if (method === "POST" && await engine.exists(path)) {
    return send(res, 409, { error: `${path} exists; PUT replaces it, PATCH edits it.`, path });
  }
  const allowTruncate = json.allowTruncate ?? (query.get("allowTruncate") === "true" ? true : undefined);
  const got = await engine.call("POST", "/api/agent/page", {
    path, content, author: caller.author,
    ...(typeof (json.summary ?? query.get("summary")) === "string" ? { summary: json.summary ?? query.get("summary") } : {}),
    ...(baseVersion === undefined ? {} : { baseVersion }),
    ...(allowTruncate === undefined ? {} : { allowTruncate }),
  });
  answer(res, got, caller);
}

async function patch(app: App, engine: WikiEngine, req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams): Promise<void> {
  const body = readJsonBody(await readText(req));
  if (!Array.isArray(body.edits)) throw new WikiBodyError("A PATCH sends JSON {edits: [{old_string, new_string, replace_all?}], summary?, baseVersion?}.");
  const caller = await callerOf(app, req);
  const refused = writeRefusal(caller, path);
  if (refused) return send(res, 403, { error: refused });
  const baseVersion = num(body.baseVersion ?? query.get("baseVersion"));
  const got = await engine.call("PATCH", "/api/agent/page", {
    path, edits: body.edits, author: caller.author,
    ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
    ...(baseVersion === undefined ? {} : { baseVersion }),
  });
  answer(res, got, caller);
}
