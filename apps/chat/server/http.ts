/**
 * The HTTP side: every endpoint under /api (apps/chat/API.md), the live socket at /api/live, the wiki under /wiki (server/wiki), and the built
 * web client for any other path.
 */
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Server as NetServer, Socket, type AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import type { AgentId, ConversationId, ConversationPatch, DutyAction, LaterPatch, MemoryInput, ReadPoint, RoomAfterRemove, RoomInput, RoomPatch, SendRequest } from "../web/src/lib/api/types.ts";
import { parseDutyInput, parseSchedule } from "../web/src/lib/api/shared/duty.ts";
import { VIEW_CARD, cardAnswer } from "../web/src/lib/api/shared/duty-card.ts";
import { NOTES_OPEN, finishedNote, finishedNotes, openNotesAnswer } from "../web/src/lib/api/shared/board-notes.ts";
import { agentConfig, agentJobList, agentRecordOf } from "./agent-config.ts";
import { agentPromptAnswer, agentPromptOutlineAnswer } from "./agent-prompt.ts";
import type { Config } from "./config.ts";
import { EntryExists, EntryMissing, HARNESS_KINDS, memoryPart, type HarnessKind } from "./agent-folder.ts";
import { AGENT_ROLES, isRulesAt, type AgentRecord, type AgentRole, type TakenOver, type WakeOn } from "./agent-store.ts";
import { App, MODELS, NotFound } from "./app.ts";
import { uploadHeaders } from "./files.ts";
import { LocalImageError, localImageFile, matches, readLocalImage, type LocalImage } from "./local-image.ts";
import { renditionWidth, Renditions, takesWebp, type SourceFile } from "./image-rendition.ts";
import { ReactionError } from "./reactions.ts";
import { LINK_IMAGE_ROUTE, LINK_THUMB_PX } from "./unfurl.ts";
import { parsePrefsPatch } from "./sidebar-prefs.ts";
import { LaterError } from "./later.ts";
import { CwdRefused } from "./projects.ts";
import { listValues, SearchFilterError } from "./search.ts";
import type { SearchSplit } from "./search-engine.ts";
import { isHostAway } from "./host/types.ts";
import { readJson } from "./store.ts";
import { areaInput } from "../scripts/duties/area-input.ts";
import { usageLive, hostsQuery, hostsReport } from "./usage.ts";
import { aboutReport } from "./about.ts";
import { Skills } from "./skills.ts";
import { consolesReport } from "./consoles.ts";
import { decideBody, ReviewRefused, SkillsReview, undoBody } from "./skills-review.ts";
import { SkillsDb, SkillsRefused, SkillsStepFailed } from "./skills-db.ts";
import { fixtureScanner, writeSkillsDbFixture } from "./skills-db-fixture.ts";
import type { InstallBody } from "../web/src/lib/api/shared/skills.ts";
import { clientTimings, inputDelays, LoopStalls, queryOf, RequestLog, viaOf } from "./request-log.ts";
import { MemoryLog, memoryNow, traceGc } from "./heap-report.ts";
import { StallProfiler } from "../../../packages/pi-host/src/stall-profile.ts";
import { readSetupError } from "../../../packages/pi-host/src/durable/fence.ts";
import { ledgerRead } from "../../../packages/pi-host/src/durable/own-ledger.ts";
import { accountRoutes, PoolError } from "./accounts.ts";
import { chatDbRoutes } from "./chat-db-routes.ts";
import { callerThread } from "./caller-thread.ts";
import { serveWiki } from "./wiki/routes.ts";
import { WikiEngine } from "./wiki/engine.ts";
import { WikiPageList } from "./wiki/pages.ts";
import { searchReach, wikiHidden } from "./test-reach.ts";
import { fencedAgent, fenceRefusal, isOwnList, ownList, toolReader, untold, type FenceScope, type OwnListDeps } from "./fence-guard.ts";
import { sharedIn } from "./wiki/shared.ts";
import { WORKSPACE_ROUTE } from "./wiki/workspaces.ts";
import { answering, compressibleFile, KeptJson, listedEntries, sendCompressed, sendFileCompressed, sendKeptJson, warmKeptJson } from "./compress.ts";
import { EVENTS_HEADER } from "../web/src/lib/api/shared/event-marks.ts";

type Params = Record<string, string>;
type Handler = (req: IncomingMessage, params: Params, query: URLSearchParams, body: () => Promise<unknown>) => Promise<unknown>;
type Route = { method: string; path: string; pattern: RegExp; keys: string[]; handler: Handler };

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".json": "application/json", ".woff2": "font/woff2", ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};
/** The most a JSON body reads into memory; POST /api/uploads streams its file to disk instead and takes any size (App.upload). */
const MAX_BODY = 40 * 1024 * 1024;

export class BadRequest extends Error {}

/**
 * A request's split of its time for the request log: the body wait and the handler's own time, and the reason a refused or failed
 * request gave (request-log.ts `RequestTiming`).
 */
type Phase = { body?: number; run?: number; err?: string; split?: SearchSplit };
const phases = new WeakMap<IncomingMessage, Phase>();

/** A search's, a timeline read's or a board write's split for its request log line, kept on the request's phase. */
function splitOf(req: IncomingMessage): SearchSplit {
  const split: SearchSplit = {};
  const phase = phases.get(req);
  if (phase) phase.split = split;
  return split;
}

function route(method: string, path: string, handler: Handler): Route {
  const keys: string[] = [];
  const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_, key: string) => {
    keys.push(key);
    return "([^/]+)";
  })}$`);
  return { method, path, pattern, keys, handler };
}

/** The route pattern a request's path matches, such as `/api/c/:id/items`, for the request log. */
function routeLabel(table: Route[], method: string, path: string): string {
  const found = table.find(r => r.method === method && r.pattern.test(path));
  if (found) return found.path;
  const workspace = WORKSPACE_ROUTE.exec(path);
  if (workspace) return `/api/c/:id/workspace${workspace[2] ? `/${workspace[2]}` : ""}`;
  const prefix = ["/api/images/", "/api/uploads/"].find(start => path.startsWith(start));
  return prefix ? `${prefix}*` : path === "/api/local-image" ? path : "unmatched";
}

async function readBytes(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new BadRequest("The request body is over 40 MB.");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const bytes = await readBytes(req);
  if (!bytes.length) return {};
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new BadRequest("The request body is not JSON.");
  }
}

const num = (value: string | null): number | undefined => (value === null || value === "" ? undefined : Number(value));

/** A memory write's body: a title and content that are not blank, and an optional path, as Prime's harness requires. */
function memoryInput(body: unknown): MemoryInput {
  const { title, content, path } = (body ?? {}) as Record<string, unknown>;
  if (typeof title !== "string" || !title.trim()) throw new BadRequest("A memory needs a title, a string that is not blank.");
  if (typeof content !== "string" || !content.trim()) throw new BadRequest("A memory needs content, a string that is not blank.");
  if (path !== undefined && (typeof path !== "string" || !path.trim())) throw new BadRequest("A memory's path is a string that is not blank when given.");
  return { title, content, ...(path === undefined ? {} : { path }) };
}

/** One read point of a Mark all as read Undo, as `POST /api/read` answered it. */
function readPoint(value: unknown): ReadPoint {
  const { room, seq, from, threads, threadsFrom } = (value ?? {}) as Record<string, unknown>;
  if (typeof room !== "string" || !room || typeof seq !== "number" || seq < 0) throw new BadRequest("A read point names its room and its seq, a number 0 or more.");
  if (from !== undefined && typeof from !== "string") throw new BadRequest("A read point's from is a post id when given.");
  const seqs = threads === undefined ? undefined : threads && typeof threads === "object" ? Object.entries(threads) : null;
  if (seqs === null || seqs?.some(([, at]) => typeof at !== "number") || (threadsFrom !== undefined && typeof threadsFrom !== "number")) {
    throw new BadRequest("A read point's threads map each root post to a seq and its threadsFrom is a seq, when given.");
  }
  return { room, seq, ...(from ? { from } : {}), ...(seqs ? { threads: Object.fromEntries(seqs) as Record<string, number> } : {}), ...(typeof threadsFrom === "number" ? { threadsFrom } : {}) };
}

/** A duties POST body: `set` with a duty definition, which upsertDuty checks, or another action with the duty's id. */
function dutyAction(body: unknown): DutyAction {
  const { action, duty, schedule } = (body ?? {}) as Record<string, unknown>;
  if (action === "set") {
    try { return { action, duty: parseDutyInput(duty) }; } catch (error) { throw new BadRequest(error instanceof Error ? error.message : String(error)); }
  }
  if (typeof duty !== "string" || !duty) throw new BadRequest("A duty action names the duty's id as duty.");
  if (action === "run" || action === "pause" || action === "resume" || action === "remove") return { action, duty };
  if (action === "schedule") {
    try { return { action, duty, schedule: parseSchedule(schedule) }; } catch (error) { throw new BadRequest(error instanceof Error ? error.message : String(error)); }
  }
  throw new BadRequest("A duty action is set, run, pause, resume, schedule or remove.");
}

/** `?kind=` of a harness entry, memory when absent. */
function harnessKind(query: URLSearchParams): HarnessKind {
  const kind = query.get("kind") ?? "memory";
  if (!(HARNESS_KINDS as readonly string[]).includes(kind)) throw new BadRequest(`An entry's kind is one of ${HARNESS_KINDS.join(", ")}.`);
  return kind as HarnessKind;
}

const text = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !value) throw new SkillsRefused(`The body names ${field}.`);
  return value;
};
const opt = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/**
 * The skills DB over the live scanner and the live review set, or on the fixture server over a throwaway tree under the data dir that the
 * real scanner reads with HOME pointed at it, so `sw skills` and the layouts run against real files there too.
 */
function skillsDb(config: Config, log: (line: string) => void, broadcast: Broadcast, skills: Skills, review: SkillsReview, scan: boolean): { db: SkillsDb; skills: Skills; firstIngest?: () => Promise<void> | undefined } {
  const piHost = join(config.home, ".local/share/pi-host/current/legacy/prime/user-history/src/chat-brief.ts");
  const file = join(config.dataDir, "chat.sqlite");
  if (!config.skillsReview.fixture) {
    const db = new SkillsDb({ file, box: config.box, home: config.home, piHostPrompt: piHost }, review.diskSteps("live"), log);
    db.viewsOffThread = true;
    // The live inventory's ingest runs in a worker thread (SkillsDb.ingestOffThread); the fixture's small one stays inline for the specs.
    // After each ingest the server carries out the verdicts the rules mark auto (SkillsDb.autoAct), once per scan.
    // A large inventory is parsed off this thread and has no parsed copy here, so the worker reads the file (Skills.parseOffThread).
    const failed = (error: unknown) => log(`skills: the ingest failed: ${error instanceof Error ? error.message : String(error)}`);
    let first: Promise<void> | undefined;
    const track = (run: Promise<unknown>) => {
      const ended = run.then(() => undefined, failed);
      first ??= ended;
    };
    const ingest = (json: unknown) => track(db.ingestOffThread(json).then(() => db.autoAct()));
    let ingested: string | undefined;
    const ingestFile = (path: string, stamp: string) => {
      if (stamp === ingested) return;
      ingested = stamp;
      track(db.ingestFileOffThread(path).then(() => db.autoAct()));
    };
    skills.attach({ ingest: once(ingest), ingestFile, overlay: rows => db.overlay(rows), lastAttempt: () => db.lastAttempt(), installPaths: () => db.installPaths() }, scan);
    return { db, skills, firstIngest: () => first };
  }
  const root = join(config.dataDir, "skills-db");
  const setFile = join(config.skillsReview.dir, "sets", "skills-db.json");
  const fixture = existsSync(setFile) && existsSync(join(root, "home"))
    ? { home: join(root, "home"), inventory: join(root, "inventory.json"), setName: "skills-db" }
    : writeSkillsDbFixture(root, { reviewDir: config.skillsReview.dir, box: config.box });
  const repo = join(import.meta.dirname, "../../..");
  const own = new Skills({ inventory: fixture.inventory, scanner: fixtureScanner(fixture, repo) }, config.box, log, scan => broadcast({ type: "skills", scan }));
  const db = new SkillsDb({ file, box: config.box, home: fixture.home, piHostPrompt: existsSync(piHost) ? piHost : null }, review.diskSteps(fixture.setName), log);
  own.attach({ ingest: once(json => (db.ingest(json), void db.autoAct().catch(error => log(`skills: the auto removal failed: ${error instanceof Error ? error.message : String(error)}`)))), overlay: rows => db.overlay(rows), lastAttempt: () => db.lastAttempt(), installPaths: () => db.installPaths() }, scan);
  return { db, skills: own };
}

type Broadcast = (event: Parameters<App["broadcast"]>[0]) => void;

/**
 * An ingest that skips the inventory it took last. A start parses the inventory once, and both the scanner's parse and its attach hand that
 * same object to the DB, so the first ingest ran twice.
 */
function once(ingest: (json: unknown) => void): (json: unknown) => void {
  let last: unknown;
  return json => {
    if (json === last) return;
    last = json;
    ingest(json);
  };
}

/**
 * The skills scanner, review and DB that the routes use; `ready`, which settles once the first inventory read ended; and `ingested`, which
 * settles once that inventory's ingest into chat.sqlite ended too, or with `ready` when it started none.
 */
export type SkillsParts = {
  skills: Skills; review: SkillsReview; db: { db: SkillsDb; skills: Skills }; ready: Promise<void>; ingested: Promise<void>;
  /** Ends the scan schedule, kills a scan that runs now, and settles once it ended. */
  stop(): Promise<void>;
};

/**
 * Builds the skills parts apart from the App, so the first ingest runs before the server takes the port. On a copy of the live data on 11-22
 * that ingest held the main thread 1.6 s (skills-db.ts ingest in a CPU profile), and on live every hand-over to a server that ran it after
 * it listened held all calls for 3.0 to 3.8 s. A successor builds them before it says it loaded (server/handoff.ts), while the old server
 * still serves; their writes to chat.sqlite are the same rows the old server's own ingest wrote.
 */
/** GET /api/skills as a `KeptJson`: the view with the scan state, whole or as the changes since `since`. */
async function viewAnswer(db: { db: SkillsDb; skills: Skills }, since: string | null): Promise<KeptJson> {
  const [{ scan }, view] = await Promise.all([db.skills.report(), db.db.viewListed()]);
  const state = JSON.stringify(scan);
  return new KeptJson("skills", [view, state], () => ({
    json: `${view.plain.slice(0, -1)},"scan":${state}}`,
    rest: `${view.rest.slice(0, -1)},"scan":${state}}`,
    entries: view.entries,
  }), since);
}

/** GET /api/skills/text as a `KeptJson`: the descriptions the view's `?since=` form leaves out. */
async function textAnswer(db: { db: SkillsDb }, since: string | null): Promise<KeptJson> {
  const view = await db.db.viewListed();
  return new KeptJson("skills/text", [view], () => ({ json: `{"skills":[${view.texts.map(e => e.json).join(",")}]}`, rest: "{}", entries: view.texts }), since);
}

/**
 * `scan: false` starts no scan on a schedule, so a test server that does not test the scan runs none: on 12-05 the test servers' scans,
 * one per `serve` call that built its own parts and none stopped, held up to 14.4 GB per test unit and froze the box for 5 minutes.
 * POST /api/skills/scan still starts one.
 */
export function skillsParts(config: Config, log: (line: string) => void, app: () => App | undefined, opts: { scan?: boolean } = {}): SkillsParts {
  const broadcast: Broadcast = event => app()?.broadcast(event);
  let warm = (): void => {};
  const skills = new Skills(config.skills, config.box, log, scan => {
    broadcast({ type: "skills", scan });
    warm();
  });
  const review = new SkillsReview(config.skillsReview, skills, config.box, {
    log,
    broadcast,
    // A live fold goes to the work thread of the agent that holds the platform role, as a message from the review, the way a duty job's
    // report reaches its chat. With no such agent the fold fails, and its note and this log say why.
    fold: async (text, requestId) => {
      const live = app();
      if (!live) throw new Error("The chat server is still starting.");
      let platform: AgentRecord;
      try {
        platform = live.agents.holder("platform");
      } catch (error) {
        log(`skills review: a fold went to no agent: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      }
      await live.host.submit(live.boards.threadOf(platform.id), { text, requestId, whenBusy: "followUp", entry: { kind: "agent.message", data: { from: "skills review", via: "skills review" } } });
    },
  });
  const db = skillsDb(config, log, broadcast, skills, review, opts.scan ?? true);
  // A new sieun-pi skill row belongs to the agent that holds the platform role (skills-model.ts `seedOwner`).
  db.db.platform = () => {
    const live = app();
    if (!live) throw new Error("skills: the chat server is still starting, so it knows no agent that holds the platform role yet.");
    return live.agents.holder("platform").id;
  };
  const ready = db.skills.report().then(() => new Promise<void>(resolve => setImmediate(resolve)));
  // The page's first read of the view and the texts finds their bytes made: after the start, each scan state and each DB change.
  warm = () => void Promise.all([viewAnswer(db, ""), textAnswer(db, "")])
    .then(answers => Promise.all(answers.map(answer => warmKeptJson(answer, "br"))))
    .catch(error => log(`skills: the first answer was not made ahead: ${error instanceof Error ? error.message : String(error)}`));
  db.db.onChange = warm;
  void ready.then(warm);
  const ingested = ready.then(() => db.firstIngest?.());
  const stop = async () => {
    review.stop();
    skills.stop();
    db.skills.stop();
    await Promise.all([skills.scanned(), db.skills.scanned()]);
  };
  return { skills, review, db, ready, ingested, stop };
}

export function routes(app: App, parts: SkillsParts, wikiPages = new WikiPageList(new WikiEngine(app.config.wikiEngine))): Route[] {
  const str = (value: string | null): string | undefined => (value === null || value === "" ? undefined : value);
  const { skills, review, db } = parts;
  const refused = (error: unknown): never => {
    throw error instanceof ReviewRefused || error instanceof SkillsRefused ? new BadRequest(error.message) : error;
  };
  const change = (run: (body: Record<string, unknown>) => Promise<unknown>) => async (_r: IncomingMessage, _p: Params, _q: URLSearchParams, body: () => Promise<unknown>) => {
    try {
      const raw = await body();
      return await run(raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {});
    } catch (error) {
      return refused(error);
    }
  };
  const folderAgent = (id: string): AgentRecord => {
    const agent = agentRecordOf(app, id);
    if (!agent) throw new NotFound(`No agent ${id}.`);
    return agent;
  };
  return [
    route("GET", "/api/ready", async () => ({ ready: true, pid: process.pid })),
    route("GET", "/api/me", async () => app.me()),
    route("GET", "/api/sidebar", async () => app.sidebar()),
    route("PUT", "/api/sidebar/layout", async (_r, _p, _q, body) => {
      const layout = await body();
      if (!layout || typeof layout !== "object" || Array.isArray(layout)) throw new BadRequest("A sidebar layout is an object with sections, placement, collapsed, sort and order.");
      return app.setSidebarLayout(layout);
    }),
    route("GET", "/api/owner-settings", async () => app.ownerSettings.get()),
    route("PATCH", "/api/owner-settings", async (_r, _p, _q, body) => app.ownerSettings.patch(await body())),
    route("PUT", "/api/owner-settings", async (_r, _p, _q, body) => app.ownerSettings.replace(await body())),
    route("POST", "/api/owner-settings/import", async (_r, _p, _q, body) => app.ownerSettings.importOld(await body())),
    route("GET", "/api/conversations", async (_r, _p, q) => {
      const archived = q.get("archived") === "1";
      // A page reads a job row the hello left out by its id (hello-lists.ts `helloConversations`), built alone.
      const id = q.get("id");
      if (id !== null) {
        const row = app.threads.listedConversation(id as ConversationId);
        return row && (archived || !row.archived) ? [row] : [];
      }
      return app.threads.conversations().filter(c => archived || !c.archived);
    }),
    route("GET", "/api/directory", async () => ({ agents: app.threads.agents(), jobs: app.threads.jobList(), rooms: app.groups.list() })),
    route("GET", "/api/models", async () => MODELS),
    // One prompt, one reply, on this box's account pool with no thread, tools or agent prompt (pi-host durable/complete.ts): a check's model call.
    route("POST", "/api/model/complete", async (_r, _p, _q, body) => {
      const b = (await body() ?? {}) as Record<string, unknown>;
      if (typeof b.prompt !== "string" || !b.prompt.trim()) throw new BadRequest("POST /api/model/complete needs {prompt, system?, model?, maxTokens?, thinking?, timeoutMs?}.");
      if (!app.host.complete) throw new BadRequest(`${app.host.name} has no model pool.`);
      const text = (key: string) => (typeof b[key] === "string" && b[key] ? { [key]: b[key] as string } : {});
      const num = (key: string) => (typeof b[key] === "number" ? { [key]: b[key] as number } : {});
      return app.host.complete({ prompt: b.prompt, ...text("system"), ...text("model"), ...text("thinking"), ...num("maxTokens"), ...num("timeoutMs") });
    }),
    route("GET", "/api/agents", async (req, _p, q) => {
      const agents = app.threads.agents({ archived: q.get("archived") === "1", test: q.get("test") === "1" });
      // A test agent's setup record (pi-host fence.ts `setupFence`) goes to its driver alone, since it names the driver's checkout copies.
      if (q.get("test") !== "1" || fencedAgent(req.headers)) return agents;
      return agents.map(agent => {
        const setup = agent.test ? readSetupError(agent.id) : undefined;
        return setup ? { ...agent, setupError: setup.reason } : agent;
      });
    }),
    route("GET", "/api/jobs", async (_r, _p, q) => {
      const agent = q.get("agent") as AgentId | null;
      if (agent && !app.threads.agent(agent)) throw new NotFound(`No agent ${agent}.`);
      const archived = q.get("archived") === "1";
      // A page reads a job the hello left out by its id or its name (hello-lists.ts `helloJobs`); an id reads its own thread alone.
      const id = q.get("id");
      if (id !== null) {
        const job = app.threads.agent(id as AgentId);
        return job?.kind === "job" && job.agent && (archived || !job.archived) && (!agent || job.agent.id === agent) ? [job] : [];
      }
      const jobs = app.threads.jobList({ archived, ...(agent ? { agent } : {}) });
      const name = q.get("name");
      return name === null ? jobs : jobs.filter(job => job.name === name);
    }),
    // The names of every job of an agent that is not archived, which a room's posts link from a code span (web lib/ui/markdown.ts `job`).
    route("GET", "/api/agents/:id/job-names", async (_r, p) => {
      if (!app.threads.agent(p.id! as AgentId)) throw new NotFound(`No agent ${p.id}.`);
      return { names: [...new Set(app.threads.jobList({ agent: p.id! as AgentId }).map(job => job.name))] };
    }),
    route("GET", "/api/agents/:id/config", async (_r, p, q) => agentConfig(app, p.id!, q.get("wait") === "1")),
    route("GET", "/api/agents/:id/jobs", async (_r, p) => agentJobList(app, p.id!)),
    route("POST", "/api/agents/:id/model-set", async (_r, p, _q, body) => {
      const { at } = ((await body()) ?? {}) as { at?: unknown };
      if (typeof at !== "number" || !Number.isFinite(at)) throw new BadRequest("at is the ms time of the owner's PATCH line in the request log.");
      return app.adoptOwnerModel(p.id!, at);
    }),
    // Keeps an agent's tool calls and tool output out of every search (agent-store.ts `privateTools`); false lets them back in.
    route("PUT", "/api/agents/:id/private-tools", async (_r, p, _q, body) => {
      const record = folderAgent(p.id!);
      const { privateTools } = ((await body()) ?? {}) as { privateTools?: unknown };
      if (typeof privateTools !== "boolean") throw new BadRequest("privateTools is true to keep the agent's tool calls and output out of search, or false.");
      app.agents.privateToolsSet(record, privateTools);
      return { agent: record.id, privateTools: record.privateTools === true };
    }),
    // When the agent's threads load a path-scoped rule file (agent-store.ts `rulesAt`): "touch" at the first touch of its paths, "before-write"
    // before the first write or edit tool call under them runs, "write" on the first write's result.
    route("PUT", "/api/agents/:id/rules-at", async (_r, p, _q, body) => {
      const record = folderAgent(p.id!);
      const { rulesAt } = ((await body()) ?? {}) as { rulesAt?: unknown };
      if (!isRulesAt(rulesAt)) throw new BadRequest('rulesAt is "touch" to load a scoped rule file at the first touch of its paths, "before-write" before the first write or edit tool call under them runs, or "write" on the first write\'s result.');
      app.agents.rulesAtSet(record, rulesAt);
      return { agent: record.id, rulesAt: record.rulesAt ?? "write" };
    }),
    // Files an existing thread under an agent as one of its threads (`Agents.alias`), such as an old thread its work was copied from.
    route("PUT", "/api/agents/:id/threads/:thread", async (_r, p) => {
      const record = folderAgent(p.id!);
      const thread = p.thread!;
      if (!app.threads.thread(thread)) throw new NotFound(`No thread ${thread}.`);
      const worker = app.agents.ofWorkThread(thread);
      if (worker) throw new BadRequest(`${thread} is the work thread of ${worker.id}, which no other agent can hold.`);
      if (app.agents.isComm(thread)) throw new BadRequest(`${thread} is a comm thread, which is never filed under an agent.`);
      const holder = app.agentStore.agentOf(thread);
      if (holder && holder.id !== record.id) throw new BadRequest(`${thread} is already filed under ${holder.id}.`);
      app.agents.alias(thread, record.id);
      return { agent: record.id, thread };
    }),
    // The chats an agent took over, whose owner corrections its Area review counts (area-review.ts `agentCorrections`); [] drops the list.
    route("PUT", "/api/agents/:id/taken-over", async (_r, p, _q, body) => {
      const record = folderAgent(p.id!);
      const { chats } = ((await body()) ?? {}) as { chats?: unknown };
      const usage = "chats is a list of {chat, ids?}: chat is the ledger's chat id, and ids, such as [\"c211\"], names the corrections taken from a chat that still lives.";
      if (!Array.isArray(chats)) throw new BadRequest(usage);
      const parsed = chats.map((one: unknown): TakenOver => {
        const { chat, ids } = (one ?? {}) as { chat?: unknown; ids?: unknown };
        if (typeof chat !== "string" || !chat.trim()) throw new BadRequest(usage);
        if (ids === undefined) return { chat };
        if (!Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === "string" && /^c\d+$/.test(id))) throw new BadRequest(usage);
        return { chat, ids: [...new Set(ids as string[])] };
      });
      app.agents.takenOverSet(record, parsed);
      return { agent: record.id, takenOver: record.takenOver ?? [] };
    }),
    // The parts an agent plays for every other agent (agent-store.ts `AgentRole`), such as `platform`; [] drops them.
    route("PUT", "/api/agents/:id/roles", async (_r, p, _q, body) => {
      const record = folderAgent(p.id!);
      const { roles } = ((await body()) ?? {}) as { roles?: unknown };
      if (!Array.isArray(roles) || !roles.every((role): role is AgentRole => AGENT_ROLES.includes(role as AgentRole))) {
        throw new BadRequest(`roles is a list of ${AGENT_ROLES.map(role => JSON.stringify(role)).join(", ")}, or [] to drop them.`);
      }
      try {
        app.agents.rolesSet(record, roles);
      } catch (error) {
        throw new BadRequest(error instanceof Error ? error.message : String(error));
      }
      return { agent: record.id, roles: record.roles ?? [] };
    }),
    route("GET", "/api/agents/:id/prompt", async (_r, p) => agentPromptAnswer(app, p.id!)),
    route("GET", "/api/agents/:id/prompt/outline", async (_r, p, q) => agentPromptOutlineAnswer(app, p.id!, q.get("wait") === "1")),
    route("GET", "/api/agents/:id/for-me", async (_r, p, q) => {
      const status = q.get("status") ?? "pending";
      if (status !== "pending" && status !== "completed" && status !== "all") throw new BadRequest("A For list's status is pending, completed or all.");
      return app.forMeList(p.id!, status);
    }),
    route("POST", "/api/agents/:id/for-me", async (_r, p, _q, body) => {
      const { messageId, messageIds, completed } = ((await body()) ?? {}) as { messageId?: unknown; messageIds?: unknown; completed?: unknown };
      if (messageIds !== undefined) {
        if (!Array.isArray(messageIds) || !messageIds.length) throw new BadRequest("messageIds is a list of For item ids, each <room id>/<post id>, such as [\"dm_vent/p41\", \"ch_1a2b3c4d/p12\"].");
        if (typeof completed !== "boolean") throw new BadRequest("A mark's completed is true to mark the items completed or false to make them pending again.");
        return app.markManyForMe(p.id!, messageIds, completed);
      }
      if (typeof completed !== "boolean") throw new BadRequest("A mark's completed is true to mark the item completed or false to make it pending again.");
      return app.markForMe(p.id!, messageId, completed);
    }),
    // What a test agent's Area review reads of the chat, which its fence shows no chat.sqlite of (scripts/duties/area-input.ts).
    route("GET", "/api/agents/:id/area-input", async (_r, p) => {
      const record = app.agents.record(p.id!);
      const input = record && areaInput({
        agent: id => (id === record.id ? record : undefined),
        aliases: id => app.agentStore.aliasedTo(id),
        posts: (room, limit) => app.agentStore.postsOf(room).slice(-limit).reverse(),
      }, record.id, Date.now());
      if (!input) throw new NotFound(`No agent ${p.id}.`);
      return input;
    }),
    route("GET", "/api/agents/:id/folder", async (_r, p, q) => {
      const folder = await app.folders.read(folderAgent(p.id!));
      return q.get("part") === "memory" ? memoryPart(folder) : folder;
    }),
    // The copies of the agent's folder on other boxes than its own (folder-copy.ts): where each is, when it last matched the agent's box
    // and what waits in it to go there. POST runs a round of each now and answers with what moved.
    route("GET", "/api/agents/:id/folder-copy", async (_r, p) => ({ copies: await app.copies.status(folderAgent(p.id!)) })),
    route("POST", "/api/agents/:id/folder-copy", async (_r, p) => ({ rounds: await app.copies.syncAgent(folderAgent(p.id!)) })),
    route("PUT", "/api/agents/:id/brief", async (_r, p, _q, body) => {
      const agent = folderAgent(p.id!);
      const { text } = ((await body()) ?? {}) as { text?: unknown };
      if (typeof text !== "string") throw new BadRequest("A brief needs text, a string; empty text deletes it.");
      await app.folders.writeBrief(agent, text);
      return app.folders.read(agent);
    }),
    route("PUT", "/api/agents/:id/working-memory", async (_r, p, _q, body) => {
      const agent = folderAgent(p.id!);
      const { text } = ((await body()) ?? {}) as { text?: unknown };
      if (typeof text !== "string") throw new BadRequest("A working memory needs text, a string; empty text deletes it.");
      await app.folders.writeWorkingMemory(agent, text);
      return app.folders.read(agent);
    }),
    // ?q= searches the whole store (best match first); without it, the newest entries after ?offset=. ?limit= defaults to 50.
    route("GET", "/api/agents/:id/memory", async (_r, p, q) => {
      const limit = Number(q.get("limit") ?? 50);
      const offset = Number(q.get("offset") ?? 0);
      if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(offset) || offset < 0) throw new BadRequest("limit is a whole number above 0 and offset a whole number from 0.");
      return app.folders.memory(folderAgent(p.id!), q.get("q") ?? "", limit, offset);
    }),
    route("POST", "/api/agents/:id/memory", async (_r, p, _q, body) => {
      const agent = folderAgent(p.id!);
      await app.folders.create(agent, "memory", memoryInput(await body()));
      return app.folders.read(agent);
    }),
    route("PUT", "/api/agents/:id/memory/:entry", async (_r, p, q, body) => {
      const agent = folderAgent(p.id!);
      await app.folders.update(agent, harnessKind(q), p.entry!, memoryInput(await body()));
      return app.folders.read(agent);
    }),
    route("DELETE", "/api/agents/:id/memory/:entry", async (_r, p, q) => {
      const agent = folderAgent(p.id!);
      await app.folders.delete(agent, harnessKind(q), p.entry!);
      return app.folders.read(agent);
    }),
    route("GET", "/api/agent-hosts", async () => app.agentHosts()),
    route("POST", "/api/agents", async (req, _p, _q, body) => {
      const input = (await body()) as Parameters<App["createAgent"]>[0];
      if (input.brief !== undefined && typeof input.brief !== "string") throw new BadRequest("A new agent's brief is text, a string, when given.");
      // A test agent's maker is the thread whose process sent this create; the read runs while the thread is made.
      const agent = await app.createAgent(input, viaOf(req) === "tailnet", input.test === true ? callerThread(req.socket) : undefined);
      // A job thread opens by link later, so only a new agent's DM comes with its first page.
      return input.kind === "job" || input.parent || !agent.room ? agent : { ...agent, opened: await app.opened(agent.room) };
    }),
    route("GET", "/api/projects", async () => app.projects()),
    route("GET", "/api/c/:id", async (_r, p) => app.header(p.id!)),
    route("PATCH", "/api/c/:id", async (req, p, _q, body) => app.patch(p.id!, (await body()) as ConversationPatch, viaOf(req) === "tailnet")),
    route("GET", "/api/c/:id/items", async (r, p, q) => {
      const opts = { before: str(q.get("before")), after: str(q.get("after")), around: str(q.get("around")), limit: num(q.get("limit")) };
      return app.items(p.id!, opts, splitOf(r));
    }),
    // A channel's or Solo room's open threads, which its header's Open threads button lists (group-rooms.ts `openThreads`).
    route("GET", "/api/c/:id/open-threads", async (_r, p, q) => app.groups.openThreads(p.id!, { before: str(q.get("before")), limit: num(q.get("limit")) })),
    route("GET", "/api/c/:id/output/:entry", async (_r, p) => {
      const entry = Number(p.entry);
      if (!Number.isSafeInteger(entry) || entry < 0) throw new BadRequest(`An output names a tool result entry id, a whole number, got ${p.entry}.`);
      const output = await app.threads.stepOutput(p.id!, entry);
      if (!output) throw new NotFound(`No tool result ${entry} in ${p.id}.`);
      return output;
    }),
    route("GET", "/api/c/:id/replies/:root", async (_r, p) => app.replies(p.id!, p.root!)),
    route("POST", "/api/uploads", async (req, _p, q) => app.upload(req.headers["content-type"] ?? "", req, str(q.get("name")))),
    route("POST", "/api/c/:id/send", async (_r, p, _q, body) => app.send(p.id!, (await body()) as SendRequest)),
    route("POST", "/api/c/:id/send/:requestId/retry", async (_r, p) => app.retrySend(p.id!, p.requestId!)),
    route("DELETE", "/api/c/:id/send/:requestId", async (_r, p) => {
      app.discardSend(p.id!, p.requestId!);
      return { ok: true };
    }),
    route("PATCH", "/api/c/:id/posts/:post", async (_r, p, _q, body) => {
      const input = ((await body()) ?? {}) as { text?: unknown; testSend?: { by?: unknown; reason?: unknown } };
      if ("text" in input) {
        if (Object.keys(input).length > 1) throw new BadRequest("A post edit carries only text.");
        return app.editPost(p.id!, p.post!, input);
      }
      const { testSend, ...rest } = input;
      if (!testSend || typeof testSend !== "object" || Object.keys(rest).length) throw new BadRequest("A post patch carries only testSend: {by, reason}.");
      return app.markTestSend(p.id!, p.post!, testSend);
    }),
    route("DELETE", "/api/c/:id/posts/:post", async (_r, p) => app.deletePost(p.id!, p.post!)),
    route("GET", "/api/unfurl", async (_r, _p, q) => ({ preview: await app.unfurl.get(q.get("url") ?? "") })),
    route("POST", "/api/c/:id/posts/:post/reactions", async (_r, p, _q, body) => {
      return app.react(p.id!, p.post!, ((await body()) ?? {}) as { emoji?: unknown; on?: unknown });
    }),
    route("POST", "/api/threads/:id/reactions", async (_r, p, _q, body) => {
      return app.reactAsAgent(p.id!, ((await body()) ?? {}) as { message?: unknown; emoji?: unknown; on?: unknown });
    }),
    // A thread's done flag (thread-done.ts), the owner's from the page.
    route("POST", "/api/c/:id/posts/:post/done", async (_r, p, _q, body) => app.threadDone(p.id!, p.post!, ((await body()) ?? {}) as { done?: unknown })),
    // A post's pin flag (pins.ts), the owner's from the page.
    route("POST", "/api/c/:id/posts/:post/pin", async (_r, p, _q, body) => app.pin(p.id!, p.post!, ((await body()) ?? {}) as { pinned?: unknown })),
    route("POST", "/api/threads/:id/edits", async (_r, p, _q, body) => {
      return app.editAsAgent(p.id!, ((await body()) ?? {}) as { message?: unknown; text?: unknown });
    }),
    // A comm thread's tell_owner or send_message, posted while its execute runs after the read-before-send check (rooms.ts `speakNow`).
    route("POST", "/api/threads/:id/speak", async (_r, p, _q, body) => app.speakAsAgent(p.id!, ((await body()) ?? {}) as { call?: unknown })),
    // A pi-host root's agent_message.send to a thread on another box (rlm.ts `sendAcross`), submitted on the box that runs it.
    route("POST", "/api/threads/:id/agent-message", async (_r, p, _q, body) => {
      return app.agentMessageAsAgent(p.id!, ((await body()) ?? {}) as { to?: unknown; text?: unknown; requestId?: unknown; whenBusy?: unknown });
    }),
    // The agent messages from a thread, or from every thread, that the outbox still keeps for a box that has not taken them.
    route("GET", "/api/threads/:id/agent-messages", async (_r, p) => app.agentMessagesWaiting(p.id!)),
    route("GET", "/api/agent-messages", async () => app.agentMessagesWaiting()),
    // The owner posts with images that a hand-over or a job brief names, with their files' paths, for pi-host's line (post-images.ts).
    route("POST", "/api/threads/:id/post-images", async (_r, p, _q, body) => app.postImagesAsAgent(p.id!, ((await body()) ?? {}) as { text?: unknown; ids?: unknown })),
    // One such file's bytes as base64, which pi-host on another box copies to its own disk before its line names the copy.
    route("GET", "/api/threads/:id/post-image", async (_r, p, q) => app.postImageAsAgent(p.id!, q.get("file"))),
    // The image files a post's text embeds by path, which a thread's pi-host checks before a send or an edit, and one part of such a file
    // from a thread on another box, which this server keeps so the post draws it (box-images.ts).
    route("POST", "/api/threads/:id/local-images", async (_r, p, _q, body) => app.localImagesAsAgent(p.id!, ((await body()) ?? {}) as { text?: unknown })),
    route("POST", "/api/threads/:id/local-image", async (_r, p, _q, body) => app.localImagePartAsAgent(p.id!, ((await body()) ?? {}) as Record<string, unknown>)),
    // An agent's read_post (later-agents.ts `read`), as its thread; the message id goes in the query, since a room-qualified one holds a slash.
    route("GET", "/api/threads/:id/post", async (_r, p, q) => app.readAsAgent(p.id!, q.get("message") ?? undefined)),
    // An agent's save_message, remind_me and list_saved_messages (later-agents.ts), as its thread.
    route("GET", "/api/threads/:id/later", async (_r, p, q) => app.laterListAsAgent(p.id!, q.get("state"))),
    route("POST", "/api/threads/:id/later", async (_r, p, _q, body) => {
      return app.laterAsAgent(p.id!, ((await body()) ?? {}) as { message?: unknown; state?: unknown; remindAt?: unknown; memo?: unknown });
    }),
    // The owner's Saved list (later.ts); pi-host's agent tools use the /api/threads/:id/later routes.
    route("GET", "/api/later", async (_r, _p, q) => {
      const state = q.get("state");
      if (state !== null && state !== "open" && state !== "archived" && state !== "done") throw new BadRequest("A Saved list's state is open, archived or done.");
      return app.later.list("owner", state ?? undefined, { test: q.get("test") === "1" });
    }),
    route("POST", "/api/later", async (_r, _p, _q, body) => ({ item: app.later.save("owner", ((await body()) ?? {}) as Record<string, unknown>) })),
    route("PATCH", "/api/later/:id", async (_r, p, _q, body) => {
      const { state, remindAt, memo, ...rest } = ((await body()) ?? {}) as Record<string, unknown>;
      if (Object.keys(rest).length) throw new BadRequest("A Saved patch carries only state, remindAt and memo.");
      return {
        item: app.later.update("owner", p.id!, { ...(state !== undefined ? { state } : {}), ...(remindAt !== undefined ? { remindAt } : {}), ...(memo !== undefined ? { memo } : {}) } as LaterPatch),
      };
    }),
    route("DELETE", "/api/later/:id", async (_r, p) => ({ item: app.later.remove("owner", p.id!) ?? null })),
    route("PUT", "/api/later/:id", async (_r, p, _q, body) => ({ item: app.restoreLater(p.id!, ((await body()) ?? {}) as Record<string, unknown>) })),
    route("POST", "/api/c/:id/abort", async (_r, p) => {
      await app.abort(p.id!);
      return { ok: true };
    }),
    route("PUT", "/api/c/:id/prefs", async (_r, p, _q, body) => {
      const patch = parsePrefsPatch(await body());
      if (typeof patch === "string") throw new BadRequest(patch);
      return app.setPrefs(p.id!, patch);
    }),
    route("POST", "/api/c/:id/read", async (_r, p, _q, body) => {
      const { seq, unreadFrom, thread } = ((await body()) ?? {}) as { seq?: number; unreadFrom?: string; thread?: string };
      if (typeof thread === "string") app.readThread(p.id!, thread);
      else if (typeof unreadFrom === "string") app.markUnread(p.id!, unreadFrom);
      else app.readShown(p.id!, typeof seq === "number" ? seq : undefined);
      return { ok: true };
    }),
    route("POST", "/api/read", async (_r, _p, _q, body) => {
      const input = ((await body()) ?? {}) as Record<string, unknown>;
      if (Array.isArray(input.restore)) {
        app.restoreReads(input.restore.map(readPoint));
        return { ok: true };
      }
      if (!Array.isArray(input.rooms) || !input.rooms.every(id => typeof id === "string")) throw new BadRequest("Mark all as read takes rooms, a list of room ids, or restore.");
      return { before: app.markAllRead(input.rooms as string[]) };
    }),
    route("GET", "/api/threads/:id/jobs", async (_r, p) => app.threads.jobs(p.id!)),
    route("GET", "/api/rooms", async (_r, _p, q) => app.groups.list({ test: q.get("test") === "1", archived: q.get("archived") === "1" })),
    route("POST", "/api/rooms", async (_r, _p, _q, body) => {
      const room = await app.groups.create((await body()) as RoomInput);
      return { ...room, opened: await app.opened(room.id) };
    }),
    route("PATCH", "/api/rooms/:id", async (_r, p, _q, body) => app.groups.update(p.id!, ((await body()) ?? {}) as RoomPatch)),
    // Adding twice, removing a non-member or setting the wakeOn a member has changes nothing; each answers the room (group-rooms.ts
    // `addMembers`, `removeMember`, `setWakeOn`).
    route("POST", "/api/rooms/:id/members", async (_r, p, _q, body) => {
      const input = ((await body()) ?? {}) as { agents?: string[]; wakeOn?: WakeOn };
      return app.addMembers(p.id!, input.agents ?? [], input.wakeOn).room;
    }),
    // A remove names the wakeOn the member had, which the page's Undo adds it back with (`RoomAfterRemove`).
    route("DELETE", "/api/rooms/:id/members/:agent", async (_r, p): Promise<RoomAfterRemove> => {
      const { room, wakeOn } = await app.removeMember(p.id!, p.agent!);
      return wakeOn ? { ...room, removed: { wakeOn } } : room;
    }),
    route("PATCH", "/api/rooms/:id/members/:agent", async (_r, p, _q, body) =>
      app.groups.setWakeOn(p.id!, p.agent!, ((await body()) as { wakeOn?: unknown } | undefined)?.wakeOn)),
    route("POST", "/api/threads/:id/members", async (_r, p, _q, body) => {
      return app.memberAsAgent(p.id!, ((await body()) ?? {}) as { room?: unknown; agent?: unknown; member?: unknown });
    }),
    route("POST", "/api/dms", async (_r, _p, _q, body) => app.openDm(((await body()) as { agent: string }).agent)),
    route("GET", "/api/dms", async () => app.rooms.summaries()),
    // `from`, `place` and `has` take comma lists and repeated params alike; a value search cannot read is the caller's error.
    route("GET", "/api/search", async (r, _p, q) => app.search.run({
      q: q.get("q") ?? "", from: listValues(q.getAll("from")), place: listValues(q.getAll("place")), in: str(q.get("in")), after: str(q.get("after")),
      before: str(q.get("before")), sort: q.get("sort") === "recent" ? "recent" : "relevance", limit: num(q.get("limit")), cursor: str(q.get("cursor")),
      brief: q.get("brief") === "1", has: listValues(q.getAll("has")), as: str(q.get("as")),
      ...(q.get("layout") === "one" || q.get("layout") === "three" ? { layout: q.get("layout") as "one" | "three" } : {}),
    }, splitOf(r)).catch((error: unknown) => {
      throw error instanceof SearchFilterError ? new BadRequest(error.message) : error;
    })),
    route("GET", "/api/search/recent", async (_r, _p, q) => app.search.recent({ after: num(q.get("after")), before: num(q.get("before")), limit: num(q.get("limit")) })),
    route("GET", "/api/pages", async (r, _p, q) => {
      // Cmd K drops its search at each key, so the engine call ends with it (wiki/pages.ts `get`).
      const left = new AbortController();
      const leave = () => left.abort();
      r.socket.once("close", leave);
      try {
        return await wikiPages.get(q.get("q") ?? "", num(q.get("limit")), wikiHidden(app.agents.list()), left.signal);
      } finally {
        r.socket.off("close", leave);
      }
    }),
    route("GET", "/api/pages/shared", async (_r, _p, q) => sharedIn({
      rooms: () => [...app.groups.rows().map(row => row.id), ...app.agents.list().map(record => record.room)],
      postsOf: room => app.agentStore.postsOf(room), isTest: room => app.agentStore.isTest(room),
    }, q.get("path") ?? "")),
    // An agent's board, duties, check-in and jobs by agent id. The thread routes take a thread id and resolve it to its agent through the
    // aliases, because pi-host's chat_board tool and the duty briefs name the thread.
    ...(["agents", "threads"] as const).flatMap(scope => [
      // A page reads and writes the board with `notes=open` and gets it without its finished steps' notes, a Done fold reads their first
      // sentences and a click one whole note (shared/board-notes.ts). An agent names no `notes` and gets every note.
      route("GET", `/api/${scope}/:id/board`, async (_r, p, q) => {
        const view = await app.boards.view(p.id!);
        return q.get("notes") === NOTES_OPEN ? openNotesAnswer(view) : view;
      }),
      route("GET", `/api/${scope}/:id/board/notes`, async (_r, p) => ({ notes: finishedNotes((await app.boards.view(p.id!)).board) })),
      route("GET", `/api/${scope}/:id/board/notes/:step`, async (_r, p) => {
        const note = finishedNote((await app.boards.view(p.id!)).board, p.step!);
        if (note === undefined) throw new NotFound(`No finished step ${p.step} with a note on the board of ${p.id}.`);
        return { note };
      }),
      route("POST", `/api/${scope}/:id/board`, async (r, p, q, body) => {
        const input = (await body()) as { ops: unknown; actor?: string; base?: unknown };
        const actor = input.actor === "agent" ? "agent" : "owner";
        if (actor === "owner" && !app.config.fixture && viaOf(r) !== "tailnet" && answersTodo(input.ops)) throw new BadRequest(OWNER_ANSWER_ERROR);
        // A refused op (a bad shape, or an agent answering a todo) is the caller's error.
        const answer = await app.boards.apply(p.id!, input.ops, actor, input.base, splitOf(r)).catch(error => {
          throw new BadRequest(error instanceof Error ? error.message : String(error));
        });
        return q.get("notes") === NOTES_OPEN ? openNotesAnswer(answer) : answer;
      }),
      route("GET", `/api/${scope}/:id/agents`, async (_r, p) => ({ agents: app.boards.chatAgents(p.id!) })),
      // A page reads and changes the duties with `view=card` and gets each row as its card draws it (shared/duty-card.ts). A script or an
      // agent names no `view` and gets every run and field.
      route("GET", `/api/${scope}/:id/duties`, async (_r, p, q) => {
        const answer = { duties: app.boards.duties(p.id!) };
        return q.get("view") === VIEW_CARD ? cardAnswer(answer) : answer;
      }),
      route("GET", `/api/${scope}/:id/duties/:duty`, async (_r, p) => {
        const duty = app.boards.duty(p.id!, p.duty!);
        if (!duty) throw new NotFound(`No duty ${p.duty} on ${p.id}; GET /api/${scope}/${p.id}/duties lists its duties.`);
        return { duty };
      }),
      route("POST", `/api/${scope}/:id/duties`, async (_r, p, q, body) => {
        const action = dutyAction(await body());
        if (!app.boards.has(p.id!)) throw new NotFound(`No agent or thread ${p.id}.`);
        // A duty definition upsertDuty refuses, or a duty id the board lacks, is the caller's error.
        const answer = await app.boards.dutyAction(p.id!, action).catch(error => {
          throw new BadRequest(error instanceof Error ? error.message : String(error));
        });
        return q.get("view") === VIEW_CARD ? cardAnswer(answer) : answer;
      }),
      route("GET", `/api/${scope}/:id/check-in`, async (_r, p) => app.boards.checkIn(p.id!)),
      route("GET", `/api/${scope}/:id/steps`, async (_r, p) => app.boards.steps(p.id!)),
      route("POST", `/api/${scope}/:id/check-in`, async (_r, p, _q, body) => {
        const patch = (await body()) as never;
        try {
          return app.boards.setCheckIn(p.id!, patch);
        } catch (error) {
          throw new BadRequest(error instanceof Error ? error.message : String(error));
        }
      }),
      // A check-in job's message to a job of its agent (check-in-job.ts); a bad body or a job the agent lacks is the caller's error.
      route("POST", `/api/${scope}/:id/job-steer`, async (_r, p, _q, body) => {
        if (!app.boards.has(p.id!)) throw new NotFound(`No agent or thread ${p.id}.`);
        const input = ((await body()) ?? {}) as { job?: unknown; text?: unknown; from?: unknown };
        return app.boards.steerJob(p.id!, input).catch(error => {
          throw new BadRequest(error instanceof Error ? error.message : String(error));
        });
      }),
      route("POST", `/api/${scope}/:id/board/hidden`, async (_r, p, _q, body) => {
        const input = (await body()) as { hidden?: unknown } | null;
        if (typeof input?.hidden !== "boolean") throw new BadRequest("A board hide body is { hidden: true } or { hidden: false }.");
        if (!app.boards.has(p.id!)) throw new NotFound(`No agent or thread ${p.id}.`);
        return app.boards.setHidden(p.id!, input.hidden);
      }),
    ]),
    route("GET", "/api/threads/:id/wakes", async (_r, p, q) => {
      const conversation = Number(q.get("conversation") ?? 1);
      if (!Number.isInteger(conversation) || conversation < 1) throw new BadRequest("conversation is a whole number from 1.");
      return { wakes: app.boards.wakes(p.id!, conversation) };
    }),
    route("DELETE", "/api/threads/:id/wakes", async (_r, p, q) => {
      const conversation = Number(q.get("conversation"));
      if (!Number.isInteger(conversation) || conversation < 2) throw new BadRequest("conversation is a job's, a whole number from 2.");
      return { dropped: app.boards.dropWakes(p.id!, conversation) };
    }),
    route("DELETE", "/api/threads/:id/wakes/:wake", async (_r, p) => {
      if (!app.boards.dropWake(p.id!, p.wake!)) throw new NotFound(`No pending wake ${p.wake} on ${p.id}; GET /api/threads/${p.id}/wakes?conversation=<n> lists each with its id.`);
      return { dropped: 1 };
    }),
    route("POST", "/api/threads/:id/wakes", async (_r, p, _q, body) => {
      try {
        return await app.boards.addWake(p.id!, (await body()) as Record<string, unknown>);
      } catch (error) {
        throw new BadRequest(error instanceof Error ? error.message : String(error));
      }
    }),
    route("POST", "/api/threads/:id/import-prime", async (_r, p, _q, body) => {
      const input = (await body()) as { prime?: string; cwd?: string };
      // `cwd` names the project folder of the moved Prime chat; the thread keeps the cwd its import gave it without one.
      if (typeof input.cwd === "string") await app.patch(p.id!, { cwd: input.cwd });
      return app.boards.importPrime(p.id!, String(input.prime ?? ""), app.config.sharedDir);
    }),
    route("GET", "/api/for-you", async () => ({ items: await app.boards.forYou() })),
    route("GET", "/api/boards", async () => app.boards.index()),
    route("GET", "/api/usage", async (_r, _p, q) => {
      const filters = { thread: str(q.get("thread")), host: str(q.get("host")), client: str(q.get("client")) };
      const [report, live] = await Promise.all([app.usageAnswers.report({ range: str(q.get("range")), bucket: str(q.get("bucket")), split: str(q.get("split")), ...filters }), usageLive(app.usage, filters)]);
      return { ...report, live };
    }),
    route("GET", "/api/usage/live", async (_r, _p, q) => usageLive(app.usage, { thread: str(q.get("thread")), host: str(q.get("host")), client: str(q.get("client")) })),
    // Each thread's agent name, which sieun-pi components/usage-collector writes on every model call row, a test agent's maker for its threads,
    // and each test agent's own name; a box with no chat server, such as the Mac, asks through its agent relay's chat proxy.
    route("POST", "/api/usage/agents", async (_r, _p, _q, body) => {
      const { threads } = ((await body()) ?? {}) as { threads?: unknown };
      if (!Array.isArray(threads) || !threads.every((thread): thread is string => typeof thread === "string")) throw new BadRequest("threads is a list of thread ids.");
      return app.agents.agentNames(threads);
    }),
    ...accountRoutes(app, route),
    ...chatDbRoutes(() => app.moves, route),
    route("GET", "/api/hosts", async (_r, _p, q) => hostsReport(app.host, app.threads, app.config.box, app.config.socket, app.config.hostsFile, hostsQuery(q))),
    route("GET", "/api/about", async (_r, _p, q) => aboutReport(app.host, app.config.box, app.config.dataDir, q.get("wait") === "1")),
    // What holds this process's memory, for a caller on this box only (heap-report.ts): its numbers now and its live heap by allocating frame.
    route("GET", "/api/debug/heap", async (req, _p, q) => {
      if (viaOf(req) === "tailnet" || !app.heapSampler) throw new NotFound("No endpoint GET /api/debug/heap.");
      const top = Math.min(Math.max(Number(q.get("top")) || 30, 1), 200);
      // ?traceGc=<seconds> has V8 log each GC with its reason for that long, 900 s at most (heap-report.ts `traceGc`).
      const trace = Math.min(Math.max(Number(q.get("traceGc")) || 0, 0), 900);
      if (trace) traceGc(trace);
      // ?profile=0 answers the memory numbers alone: a read of the profile makes V8 run a major GC first.
      if (q.get("profile") === "0") return { box: app.config.box, upMin: Math.round(process.uptime() / 60), memory: memoryNow() };
      // ?allocated=<seconds> answers what was allocated in that window, alive or not, and starts the live view's samples again.
      // ?promoted=<seconds> answers the same for what lived through a minor GC, the objects that fill the old space.
      const promoted = Math.min(Math.max(Number(q.get("promoted")) || 0, 0), 120);
      const seconds = promoted || Math.min(Math.max(Number(q.get("allocated")) || 0, 0), 120);
      const holders = seconds ? await app.heapSampler.allocated(seconds, top, promoted > 0) : await app.heapSampler.top(top);
      return { box: app.config.box, upMin: Math.round(process.uptime() / 60), memory: memoryNow(), ...holders };
    }),
    // The events and JSON text that went to every open page, a page that watches no room too (page-events.ts).
    route("GET", "/api/debug/events", async () => app.toEveryPage.report()),
    route("GET", "/api/consoles", async () => consolesReport(app.config.consoles)),
    route("GET", "/api/skills", async (_r, _p, q) => viewAnswer(db, q.get("since"))),
    route("GET", "/api/skills/text", async (_r, _p, q) => textAnswer(db, q.get("since"))),
    route("GET", "/api/skills/inventory", async (_r, _p, q) => {
      const report = await skills.report();
      const { inventory } = report;
      return new KeptJson("skills/inventory", [inventory, report.readError, JSON.stringify(report.scan)], () => ({
        json: JSON.stringify(report),
        rest: JSON.stringify({ ...report, inventory: inventory && { ...inventory, skills: undefined } }),
        entries: listedEntries(inventory?.skills ?? []),
      }), q.get("since"));
    }),
    route("POST", "/api/skills/scan", async () => ({ scan: db.skills.startScan().scan })),
    route("GET", "/api/skills/check", async () => db.db.check()),
    route("GET", "/api/skills/moves", async () => ({ moves: db.db.moves() })),
    route("POST", "/api/skills/apply", change(async b => db.db.apply({ dryRun: b.dryRun === true }))),
    route("POST", "/api/skills/install", change(async b => db.db.install({
      name: text(b.name, "name"), box: text(b.box, "box"), runtime: text(b.runtime, "runtime") as InstallBody["runtime"], agent: opt(b.agent),
      mode: b.mode === "copy" ? "copy" : "link", path: opt(b.path), source: opt(b.source),
    }))),
    route("POST", "/api/skills/remove", change(async b => db.db.remove({ target: text(b.target, "target") }))),
    route("POST", "/api/skills/adopt", change(async b => db.db.adopt({ copyId: text(b.copyId, "copyId"), skillId: opt(b.skillId) }))),
    route("POST", "/api/skills/move", change(async b => db.db.move({ installId: text(b.installId, "installId"), path: text(b.path, "path") }))),
    route("POST", "/api/skills/merge", change(async b => db.db.merge({ skillId: text(b.skillId, "skillId"), into: text(b.into, "into") }))),
    route("POST", "/api/skills/own", change(async b => db.db.own({ skillId: text(b.skillId, "skillId"), owner: text(b.owner, "owner") }))),
    route("POST", "/api/skills/undo", change(async b => db.db.undo({ moveId: text(b.moveId, "moveId") }))),
    route("GET", "/api/skills/doc", async (_r, _p, q) => {
      const id = q.get("id");
      if (!id) throw new BadRequest("A skill doc names its row as ?id=, the id GET /api/skills lists.");
      return skills.doc(id);
    }),
    route("GET", "/api/skills/review", async (_r, _p, q) => review.report(q.get("set"))),
    route("GET", "/api/skills/review/item", async (_r, _p, q) => {
      const id = q.get("id");
      if (!id) throw new BadRequest("A review item names its id as ?id=, an id GET /api/skills/review lists.");
      return review.item(q.get("set"), id);
    }),
    route("POST", "/api/skills/review/decide", async (_r, _p, _q, body) => {
      try {
        return await review.decide(decideBody(await body()));
      } catch (error) {
        return refused(error);
      }
    }),
    route("POST", "/api/skills/review/undo", async (_r, _p, _q, body) => {
      try {
        return await review.undo(undoBody(await body()));
      } catch (error) {
        return refused(error);
      }
    }),
    // A test agent's fenced call reads its own copy, else the ledger its driver named at its create, in place of the owner's (pi-host own-ledger.ts).
    route("GET", "/api/corrections", async req => {
      const fenced = fencedAgent(req.headers);
      const record = fenced ? app.agents.record(fenced) : undefined;
      if (record?.test && app.routing && record.host !== app.config.box) return await app.awayLedger(record);
      const named = record ? ledgerRead({ ...record, dir: app.agents.folderDirOn(record) }) : undefined;
      return readJson(named ?? join(app.config.sharedDir, "corrections.json"), { corrections: [] });
    }),
  ];
}

/**
 * How long a hand-over's drain lets a write in flight run (`forwardDrain`). A write is never cut short there, because a cut one could leave
 * its pi-host half made with no chat row: the slowest write on 11-21 took 8.8 s (POST /api/threads/:id/board), and 65 of its writes passed
 * 2 s. New calls wait behind such a write, which happens in about 0.1 of a day's 70 hand-overs. 30 s is above every write seen.
 * Hard limit, for data integrity: past it the write is cut with no answer (`forwardDrain`), sized from the 8.8 s slowest write of 11-21.
 */
export const WRITE_WAIT_MS = 30_000;

/** How long the server keeps an idle keep-alive connection open; see `serve`. */
export const KEEP_ALIVE_MS = 100_000;

/**
 * `wikiPages` is the Wiki view's list, which main.ts reads while the server it follows still serves, so a release's first open finds it.
 * `profiler` names the code in each loop stall. Its first start logs every compiled function and held the loop 312 ms on a copy of the
 * live data on 11-29 (450 to 800 ms in the live starts' "routes" that day), so main.ts starts it before a successor's predecessor stops.
 * The server's close stops what it started: the stall timer with its profiler, the memory log, and the skills parts it built when the
 * caller passed none, with a scan that runs. Parts a caller passed stay the caller's to stop.
 */
export function serve(app: App, given?: SkillsParts, wikiPages?: WikiPageList, profiler?: StallProfiler): Server {
  const parts = given ?? skillsParts(app.config, app.log, () => app);
  const table = routes(app, parts, wikiPages);
  app.socketRead = (path, req) => readRoute(table, path, req);
  const requests = new RequestLog(join(app.config.dataDir, "requests"), app.log);
  // A profiler samples the loop every 20 ms, so each stall line names the code that held it; pi-host measured 0.3 s of CPU a minute for it
  // (stall-profile.ts). The fixture and the tests run without it.
  const stalls = new LoopStalls(profiler ?? (app.config.fixture ? undefined : new StallProfiler()));
  // A line a minute of what the process holds, beside the request log (heap-report.ts); the fixture and the tests write none.
  const memory = app.config.fixture ? undefined : new MemoryLog(join(app.config.dataDir, "requests"), app.log);
  if (memory) void memory.write();
  const server = createServer((req, res) => {
    const window = windows.get(server);
    if (window && !passThrough(req)) {
      held.add(req);
      res.setHeader("x-apps-chat-forwarded", "held");
      return void window.writes.push([req, res]);
    }
    const target = forwarding.get(server);
    if (target) {
      forwarded.set(server, (forwarded.get(server) ?? 0) + 1);
      // "reused" when the connection answered a call before this one, so a client kept it across the stop; "fresh" when the old server
      // accepted it just before its stop and this is its first call.
      res.setHeader("x-apps-chat-forwarded", conns.get(server)?.get(req.socket as Socket)?.served ? "reused" : "fresh");
      return forward(target, req, res);
    }
    const path = (req.url ?? "/").split("?")[0]!;
    const method = req.method ?? "GET";
    if (path === "/api/timings" && method === "POST") return void takeTimings(table, requests, app.log, req, res);
    if (path.startsWith("/api/")) {
      // Named before the handler runs, so the answer holds every event counted here (shared/event-marks.ts).
      res.setHeader(EVENTS_HEADER, app.eventMark());
      const started = performance.now();
      const late = Math.round(stalls.before(started));
      const phase: Phase = {};
      phases.set(req, phase);
      res.once("close", () => requests.write({
        at: Date.now(), src: "server", m: method, r: routeLabel(table, method, path), p: path, ...queryOf(req.url), s: res.writableFinished ? res.statusCode : 0, ms: performance.now() - started,
        ...phase, ...stalls.worst(started), ...(late ? { late, ...stalls.behind(started) } : {}), via: viaOf(req), ...uaOf(req),
      }));
    }
    void handle(app, table, req, res);
  });
  track(server);
  server.once("close", () => {
    stalls.stop();
    memory?.stop();
    if (!given) void parts.stop();
  });
  // A whole request may take as long as its body takes to arrive, so an upload of any size over a slow link ends (App.upload);
  // Node's 300 s default cut such uploads off. headersTimeout still drops a client that never finishes its headers.
  server.requestTimeout = 0;
  // tailscale serve keeps an idle connection to this server for 90 s (IdleConnTimeout in getTransport, ipn/ipnlocal/serve.go, v1.104.6 on
  // us-metal02) and sends a call that is not idempotent, such as a reaction, once: if the server's close meets that call on the wire, the
  // owner gets a bare 502. Node closes an idle connection after 5 s by default, so the server closed first all day. KEEP_ALIVE_MS outlasts
  // the proxy's 90 s, so the proxy closes first, and Node wants headersTimeout above it.
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  server.headersTimeout = KEEP_ALIVE_MS + 1000;
  server.on("upgrade", (req, socket, head) => {
    const window = windows.get(server);
    if (window && socket instanceof Socket) return void window.upgrades.push({ raw: rawRequest(req, head), socket: socket.pause() });
    // A live socket asked for on a kept connection after a hand-over reconnects on a new connection, which reaches the successor.
    if (forwarding.has(server)) return void socket.destroy();
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname !== "/api/live") {
      socket.destroy();
      return;
    }
    app.wss.handleUpgrade(req, socket, head, ws => app.wss.emit("connection", ws, req));
  });
  return server;
}

/**
 * Each server's connections other than live sockets, with the calls each has in flight, whether it answered one yet and whether `drain`
 * ended it, which `drain` reads.
 */
type Conn = { busy: Map<IncomingMessage, ServerResponse>; served: boolean; ended: boolean; lastAt: number; asked: boolean };
const conns = new WeakMap<Server, Map<Socket, Conn>>();
const draining = new WeakSet<Server>();
const winding = new WeakSet<Server>();
/**
 * A call from any fetch on this box (undici's default `user-agent: node`) gets its connection closed after the answer: pi-host's ChatApp
 * (packages/pi-host/src/durable/chat-app.ts), the walk and blind scripts, and duty helpers that use fetch. A hand-over's old process keeps
 * every idle connection open and passes its next call on, and a fetch pool keeps idle connections for its whole life, so closing them per
 * call leaves the old process none. Clients that are not a fetch keep theirs: browsers through tailscale serve (tailscale-user-login), the
 * Python board helpers (urllib, a new connection per call anyway) and unixbridge.mjs, which passes its browser's own headers. In 4 live hand-overs at 11:29 to 11:30Z on 11-22, every connection the old process kept (3 to 39)
 * was pi-host's idle undici pool, and each carried one more call through the old process: 52 forwarded calls, up to 27.6 s after the stop.
 * A browser comes through tailscale serve and keeps its connections. A new loopback connection per call costs a TCP handshake on lo.
 */
const oneShot = (req: IncomingMessage): boolean => req.headers["user-agent"] === "node" && !req.headers["tailscale-user-login"];

/** When each server's wind-down began, and how many calls it forwarded after its drain, which the hand-over's log lines report. */
const windAt = new WeakMap<Server, number>();
const forwarded = new WeakMap<Server, number>();

/**
 * From a hand-over's start until its stop, every answer carries `Connection: close`, so a client that is calling opens its next call on a
 * new connection, which the successor takes once it listens. Only the connections idle for that whole window stay with the old process,
 * which runs outside cpu-protect.py's core scope once the successor is the main process: at load 170 on 11-22 a call it forwarded waited
 * up to 11 s.
 */
export function windDown(server: Server, on = true): void {
  if (on) {
    winding.add(server);
    windAt.set(server, Date.now());
  } else winding.delete(server);
}

function track(server: Server): void {
  const open = new Map<Socket, Conn>();
  conns.set(server, open);
  server.on("connection", (socket: Socket) => {
    open.set(socket, { busy: new Map(), served: false, ended: false, lastAt: 0, asked: false });
    socket.once("close", () => open.delete(socket));
  });
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    const conn = open.get(req.socket as Socket);
    if (!conn || forwarding.has(server) || held.has(req)) return;
    conn.asked = true;
    conn.busy.set(req, res);
    if (draining.has(server) || winding.has(server) || oneShot(req)) res.shouldKeepAlive = false;
    res.once("close", () => {
      conn.busy.delete(req);
      conn.served = true;
      conn.lastAt = Date.now();
    });
  });
  server.on("upgrade", (req: IncomingMessage) => open.delete(req.socket as Socket));
}

/**
 * Stops taking connections and resolves once every connection it took has answered its calls, or after `maxMs` with the rest cut, with a
 * line that says what it waited for. A release restart used to end the process mid-call, so a send or a change in flight failed with "Load
 * failed" in the owner's browser. 99.9% of the 128,600 server lines of 11-21 and 11-22 answered within 1.5 s, so the default waits 2 s; the
 * longest took 10.8 s.
 * http's own close also ends a connection accepted just before whose request was not read yet, and the hand-over spec
 * (test/server/handoff.test.ts) saw that as ECONNRESET on 1 or 2 of about 300 calls in 2 of 3 runs on 11-22, so only net's close runs here:
 * a connection that answered a call and holds none is ended, and a new one is kept until its call answered. A new one that sent nothing
 * within SILENT_MS is a client's spare connection and is ended too. A call in flight answers with `Connection: close`, so its client does not
 * send another on that connection.
 * A connection that answered a call within SILENT_MS is ended only once it stayed quiet that long, and a call that comes on it meanwhile
 * answers with `Connection: close`: in after-walk 4 on 11-22, 3 calls that a polling client sent just before an end met the ended
 * connection and got no answer (status 0 in the request log at 09:46:24.219Z), and the walk's front showed 2 of them as 502.
 * An ended connection counts as done once it holds no call, without its client's close: http's server keeps a connection half open after
 * its own end until the client closes, and in 4 of 5 live hand-overs on 11-22 (09:33 to 09:34Z) the stop waited the whole 2 s with no call
 * answered in it. Live sockets end with the app.
 */
export async function drain(server: Server, maxMs = 2000, mode: "end" | "forward" = "end"): Promise<string> {
  const address = server.address();
  draining.add(server);
  if (mode === "forward" && address && typeof address === "object") return forwardDrain(server, address, maxMs);
  netClose.call(server);
  const open = conns.get(server) ?? new Map<Socket, Conn>();
  const began = Date.now();
  const end = began + maxMs;
  let ended = 0;
  for (let wait = 0; ; wait = 10) {
    // Each check runs only after the event loop read its sockets: the timer ends the current loop turn, and setImmediate runs after the next
    // poll phase. After a stall of 100 ms or more, a check that ran first ended a connection whose next call already sat unread on it, and
    // that call got no answer.
    await new Promise(resolve => setTimeout(resolve, wait));
    await new Promise(resolve => setImmediate(resolve));
    const silent = Date.now() - began >= SILENT_MS;
    let waiting = 0;
    for (const [socket, conn] of open) {
      if (conn.busy.size) {
        for (const res of conn.busy.values()) if (!res.headersSent) res.shouldKeepAlive = false;
        waiting += 1;
        continue;
      }
      if (conn.ended) continue;
      if ((conn.served && Date.now() - conn.lastAt >= SILENT_MS) || (silent && socket.bytesRead === 0)) {
        conn.ended = true;
        ended += 1;
        socket.end();
      } else waiting += 1;
    }
    if (!waiting || Date.now() >= end) break;
  }
  const cut = [...open.values()].flatMap(conn => [...conn.busy.keys()].map(req => `${req.method} ${req.url}`));
  const halfOpen = [...open.values()].filter(conn => conn.ended && !conn.busy.size).length;
  return `drained in ${Date.now() - began} ms: ended ${ended} idle connections (${halfOpen} not closed by their client yet)` +
    (cut.length ? `, cut ${cut.length} calls at ${maxMs} ms: ${cut.slice(0, 5).join(", ")}` : "");
}
/** Where a server that handed its port over sends the calls that come on its kept connections: the port it listened on. */
const forwarding = new WeakMap<Server, AddressInfo>();

/** A live socket asked for in a hand-over's window: the request as it came on the wire and its connection, which the successor takes over. */
export type HeldUpgrade = { raw: Buffer; socket: Socket };

/**
 * A hand-over's window, from the old server's drain until its successor listens. The old server keeps taking connections and answers each
 * read (`passThrough`) from its App, whose state no longer changes once it stopped, so no call waits in the socket's queue while the
 * successor reads its state and starts: at 05:02Z on 11-30 the successor took the port 1,539 ms after the old server's stop. Each write is
 * held, because a write here would be dropped (disk.ts `seal`), and passed to the successor once it listens (`passOn`), and so is each live
 * socket asked for meanwhile.
 */
type Window = { address: AddressInfo; writes: [IncomingMessage, ServerResponse][]; upgrades: HeldUpgrade[] };
const windows = new WeakMap<Server, Window>();
/** The writes a window holds, which `track` leaves out of the calls the drain waits for. */
const held = new WeakSet<IncomingMessage>();

/** The request line and headers of an upgrade as the client sent them, and the bytes that came after them. */
function rawRequest(req: IncomingMessage, head: Buffer): Buffer {
  const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
  for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
  return Buffer.concat([Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"), head]);
}

/**
 * A hand-over's drain. The old server opens its window (`Window`): it answers reads, holds new writes, and keeps every connection it holds.
 * Every answer from now on carries `Connection: close`, so a client opens its next call on a new connection, which reaches the successor
 * once it listens. Ending an idle connection instead races a call its client sends on it at that moment: in after-walk 5 on 11-22 such a
 * call got no answer, which tailscale serve answers with a bare 502 and does not retry when the call is not idempotent. The old server then
 * closes no connection itself (`lingerForwarding`).
 * Resolves once the App's own writes in flight answered, or after `maxMs` with the rest cut.
 */
async function forwardDrain(server: Server, address: AddressInfo, maxMs: number): Promise<string> {
  const open = conns.get(server) ?? new Map<Socket, Conn>();
  const began = Date.now();
  windows.set(server, { address, writes: [], upgrades: [] });
  for (const conn of open.values()) for (const res of conn.busy.values()) if (!res.headersSent) res.shouldKeepAlive = false;
  const holding = () => [...open.values()].flatMap(conn => [...conn.busy.keys()].filter(req => !passThrough(req)));
  while (holding().length && Date.now() - began < maxMs) await new Promise(resolve => setTimeout(resolve, 10));
  // A write still running at the limit is cut: its connection ends with no answer, so its client sees an error and not a 2xx from a handler
  // whose chat-store writes the seal will drop. Its pi-host part may still land.
  const cut = holding().map(req => {
    req.socket.destroy();
    return `${req.method} ${req.url}`;
  });
  const left = [...open.values()].flatMap(conn => [...conn.busy.keys()].filter(passThrough)).length;
  const since = windAt.get(server);
  const inWindow = since === undefined ? 0 : [...open.values()].filter(conn => conn.lastAt >= since).length;
  return `drained in ${Date.now() - began} ms, keeping ${open.size} connections (${[...open.values()].filter(conn => !conn.served).length} never used, ` +
    `${inWindow} answered a call since the successor started); reads answer here and writes wait for the successor` +
    (left ? `, ${left} reads and wiki calls still running here` : "") + (cut.length ? `, cut ${cut.length} calls at ${maxMs} ms: ${cut.slice(0, 5).join(", ")}` : "");
}

/**
 * Ends a hand-over's window once the successor listens: this server stops taking connections, sends each held write to the successor, and
 * from now on sends every call on a kept connection there too (`forward`). Returns the held live sockets, which the successor takes over,
 * and a line for the log.
 */
export function passOn(server: Server): { upgrades: HeldUpgrade[]; line: string } {
  netClose.call(server);
  const window = windows.get(server);
  if (!window) return { upgrades: [], line: "no window was open" };
  windows.delete(server);
  forwarding.set(server, window.address);
  for (const [req, res] of window.writes) forward(window.address, req, res);
  return { upgrades: window.upgrades, line: `passed ${window.writes.length} held writes and ${window.upgrades.length} live sockets on` };
}

/**
 * A call that writes none of the chat's own stores: a read (GET or HEAD), which passes through to pi-host or reads memory, a `/wiki`
 * call, whose store is the wiki engine, or a POST /api/model/complete, which only asks pi-host's model pool. The drain does not wait for one. It finishes on the old process, which keeps its pi-host client
 * open (`App.stop({ keepHost })`) and stays while the call's connection is open (`lingerForwarding`), and a write it would make there is
 * dropped (disk.ts `seal`). In after-walk 8 on 11-22, two wiki PATCHes of about 4 s held two hand-overs' drains to their 2 s cap, so new
 * calls waited up to 4 s; both edits landed once. On 11-21, 109 of the 183 calls over 2 s were reads (90 GET /api/c/:id/items, 14
 * GET /api/agents/:id/board, 9 GET /api/agents/:id/config, 5 GET /api/usage/live).
 */
const passThrough = (req: IncomingMessage): boolean =>
  req.method === "GET" || req.method === "HEAD" || (req.url ?? "").startsWith("/wiki") || (req.url ?? "").split("?")[0] === MODEL_COMPLETE;
/**
 * Duty helpers' model calls, 1.2 to 3.2 s each: in a walk on 11-30 at box load 265 to 300, 4 to 16 of them in flight held each
 * hand-over's drain 1.3 to 2.8 s while every new call waited in the socket's queue.
 */
const MODEL_COMPLETE = "/api/model/complete";

/** Sends one call to the successor and passes its answer back with `Connection: close`. The old process runs no handler and writes nothing. */
function forward(target: AddressInfo, req: IncomingMessage, res: ServerResponse): void {
  res.shouldKeepAlive = false;
  const headers = { ...req.headers, connection: "close" };
  const upstream = httpRequest({ host: target.address, port: target.port, method: req.method, path: req.url, headers, agent: false }, answer => {
    const back = { ...answer.headers };
    delete back.connection;
    delete back["keep-alive"];
    res.writeHead(answer.statusCode ?? 502, answer.statusMessage, back);
    answer.pipe(res);
  });
  upstream.on("error", error => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    res.end(`the old server could not pass this call to the new one: ${error.message}`);
  });
  req.pipe(upstream);
}

/**
 * After the successor took over, the old process stays only while it holds a connection, and at most `maxMs`, the server's keep-alive
 * timeout, by when tailscale serve (90 s) has closed its idle ones first. Resolves with what it did.
 */
export async function lingerForwarding(server: Server, maxMs = KEEP_ALIVE_MS + 5000): Promise<string> {
  const open = conns.get(server) ?? new Map<Socket, Conn>();
  const began = Date.now();
  const held = open.size;
  // `ss -tnp` reads every process's sockets and took 0.5 to 0.7 s on us-metal02 on 11-23, so it runs beside the wait and holds the exit no
  // longer than the bound.
  const looked = peersOf(server, [...open.keys()]);
  while (open.size && Date.now() - began < maxMs) await new Promise(resolve => setTimeout(resolve, 100));
  const peers = await Promise.race([looked, new Promise<string>(resolve => setTimeout(resolve, Math.max(0, began + maxMs - Date.now()), "peers unknown: ss did not answer in time").unref())]);
  return `forwarded ${forwarded.get(server) ?? 0} calls in ${Date.now() - began} ms; ${held} connections were open (${peers}), ${open.size} still open at the end`;
}

/** Which processes hold the given connections, by their local port in `ss -tnp`, as "name xN" counts; "peers unknown" when ss fails. */
async function peersOf(server: Server, sockets: Socket[]): Promise<string> {
  const port = forwarding.get(server)?.port;
  if (!port || !sockets.length) return "no peers";
  // Read before the lookup, while each socket is still open: a closed socket no longer knows its peer.
  const remotes = sockets.map(socket => ({ port: socket.remotePort ?? 0, address: socket.remoteAddress }));
  try {
    const { stdout } = await promisify(execFile)("ss", ["-tnpH", "state", "established", `( dport = :${port} )`], { timeout: 5000 });
    const byPort = new Map<number, string>();
    for (const line of stdout.split("\n")) {
      const local = /\s\S+:(\d+)\s+\S+:\d+\s/.exec(line);
      const name = /users:\(\("([^"]+)",pid=(\d+)/.exec(line);
      if (local) byPort.set(Number(local[1]), name ? `${name[1]} ${name[2]}` : "unknown");
    }
    const counts = new Map<string, number>();
    for (const remote of remotes) {
      const who = byPort.get(remote.port) ?? (remote.address === "127.0.0.1" ? "loopback, not in ss" : String(remote.address));
      counts.set(who, (counts.get(who) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1]).map(([who, n]) => `${who} x${n}`).join(", ");
  } catch (error) {
    return `peers unknown: ${error instanceof Error ? error.message : String(error)}`;
  }
}

const netClose = NetServer.prototype.close;
/**
 * A client on this box, tailscale serve included, sends its request within a few ms of its connect: over 500 loopback connects on us-metal02
 * on 11-22 the first byte came 0.2 ms after the accept at the median, 1.3 ms at p99 and 4.7 ms at most.
 */
const SILENT_MS = 100;

/**
 * Whether board ops write an answer on a todo, which the reducer stores as the owner's (`answeredBy: "owner"`) and the send guard reads as
 * his approval of an outside send (owner-ok.ts, c37). A reply of null clears an answer and approves nothing.
 */
export const answersTodo = (ops: unknown): boolean =>
  Array.isArray(ops) && ops.some(op => (op as { op?: unknown } | null)?.op === "todo_update" && typeof (op as { reply?: unknown }).reply === "string");

/**
 * Hard limit, it guards an outside send (c37): a todo's answer is saved only from the owner's page, a request tailscale serve passed on from
 * another of his devices (`viaOf`). Until 11-30 a board write that named no actor counted as the owner's from any caller, so a job on this
 * box could post `{ops: [{op: "todo_update", reply: "Send it", done: true}]}` and pass the send guard with its own todo. The fixture takes
 * the answer from any caller, since its specs and their pages write over loopback and it holds no real board.
 */
export const OWNER_ANSWER_ERROR =
  "Not saved: only the owner answers a todo, from his own page. This request did not come from one of his devices through tailscale serve. " +
  "Ask with a todo and wait for his answer on the board; an outside send needs that answer (c37).";

/**
 * A caller that is no browser, named by the first word of its User-Agent, such as `node` for a pi-host tool call. tailscale serve puts the
 * owner's login on any of his nodes' calls, so on 11-23 a search line via tailnet could be his Cmd K or a script, and 86 of 93 had no
 * page timing beside them (~/work/p279-search/p279-held.md).
 */
const uaOf = (req: IncomingMessage): { ua?: string } => {
  const agent = req.headers["user-agent"] ?? "";
  return agent.startsWith("Mozilla/") ? {} : { ua: (agent.split(/[\s/]/)[0] || "none").toLowerCase().slice(0, 40) };
};

/** POST /api/timings: the web client's wait for each call it made (request-log.ts), with each path named by its route. */
async function takeTimings(table: Route[], requests: RequestLog, log: (line: string) => void, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const at = Date.now();
    const body = await readBody(req);
    const sent = clientTimings(body);
    const samples = sent.filter(sample => sample.id === undefined || requests.firstTake(sample.id, at));
    const via = viaOf(req);
    const minutes = inputDelays(body);
    const fresh = minutes.filter(minute => requests.firstTake(minute.id, at));
    for (const minute of fresh) requests.writeInput({ at, src: "input", ...minute, via });
    for (const sample of samples) {
      const r = routeLabel(table, sample.m, sample.p);
      requests.write({ at, src: "client", ...sample, r, via });
      if (sample.err !== undefined) log(`client ${sample.m} ${r} ${sample.p} ${sample.shown ? "Not delivered" : sample.s || "unreached"} (${via}): ${sample.err}`);
    }
    json(res, 200, { taken: samples.length + fresh.length, again: sent.length - samples.length + minutes.length - fresh.length });
  } catch (error) {
    json(res, 400, { error: error instanceof Error ? error.message : String(error) });
  }
}

function json(res: ServerResponse, status: number, value: unknown): void {
  sendCompressed(res, status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, JSON.stringify(value));
}

/** One agent's rows of the chat's lists, a test agent's too, for its fenced reads (fence-guard.ts `ownList`). */
const ownListDeps = (app: App): OwnListDeps => ({
  agent: id => app.threads.agent(id),
  jobs: (agent, archived) => app.threads.jobList({ archived, agent }),
  rooms: (ids, archived) => app.groups.list({ test: true, archived }).filter(room => ids.includes(room.id)),
  dm: agent => app.rooms.summaries(record => record.id === agent),
  threadRows: threads => app.threads.threadRows(threads),
  roomRows: ids => app.groups.summaries(row => ids.includes(row.id)),
});

async function handle(app: App, table: Route[], req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://x");
  const path = url.pathname;
  // A call from a test agent's fenced command, which pi-host's chat proxy names (fence-guard.ts).
  const fenced = fencedAgent(req.headers);
  const reach = (agent: string): FenceScope | undefined => {
    const record = app.agents.record(agent);
    const found = record && searchReach(app.agentStore, record.workThread);
    return found && record ? { agent: record.id, rooms: [...found.channels, ...found.solos, ...found.dms], threads: [...found.threads, ...Object.values(record.comm ?? {})] } : undefined;
  };
  if (fenced) {
    const why = fenceRefusal({ agentOf: id => app.agents.record(id), reach }, fenced, req.method ?? "GET", path);
    if (why) return refuse(app, table, req, res, 403, `Refused: ${why}.`);
    // Its search reads as its own work thread, whatever `as` it names (search.ts `run`), as its search_messages tool does.
    const work = app.agents.record(fenced)?.workThread;
    if (path === "/api/search" && work) {
      url.searchParams.set("as", work);
      req.url = `${path}?${url.searchParams}`;
    }
  }
  try {
    if (await serveWiki(app, req, res, url)) return;
    if (path.startsWith("/api/images/")) return await serveEntryImage(app, path, res);
    if (path.startsWith("/api/uploads/")) return await serveUpload(res, app.store.imagePath(path.slice("/api/uploads/".length).replace(/[^\w.-]/g, "")), url.searchParams, req, renditionsOf(app));
    if (path === "/api/local-image" && req.method === "GET") {
      const width = renditionWidth(url.searchParams.get("w"));
      if (width === undefined) return json(res, 400, { error: "w is a width in px, a whole number over 0." });
      // `from`: a test agent's post, whose /tmp paths read its own /tmp folder (local-image.ts `useOwnTmp`).
      const from = url.searchParams.get("from") ?? undefined;
      if (width !== null) return await serveLocalRendition(url.searchParams.get("path") ?? "", width, req, res, renditionsOf(app), from);
      return await serveLocalImage(url.searchParams.get("path") ?? "", req.headers["if-none-match"], res, from);
    }
    if (path === LINK_IMAGE_ROUTE && req.method === "GET") return await serveLinkImage(app, url.searchParams.get("src") ?? "", req, res);
    if (path.startsWith("/api/")) {
      for (const r of table) {
        if (r.method !== req.method) continue;
        const match = r.pattern.exec(path);
        if (!match) continue;
        const params: Params = {};
        r.keys.forEach((key, i) => (params[key] = decodeURIComponent(match[i + 1]!)));
        let parsed: Promise<unknown> | undefined;
        const phase = phases.get(req);
        const timedBody = async (): Promise<unknown> => {
          const asked = performance.now();
          try {
            return await readBody(req);
          } finally {
            if (phase) phase.body = performance.now() - asked;
          }
        };
        const ran = performance.now();
        // A test agent's fenced read of a list gets its own rows alone (fence-guard.ts `ownList`); the guard above let only its own reads through.
        const value = fenced && isOwnList(path)
          ? ownList(ownListDeps(app), path, url.searchParams, reach(fenced) ?? { agent: fenced, threads: [], rooms: [] })
          : await r.handler(req, params, url.searchParams, () => (parsed ??= timedBody()));
        if (phase) phase.run = performance.now() - ran - (phase.body ?? 0);
        if (value instanceof KeptJson) return await sendKeptJson(res, { "content-type": "application/json; charset=utf-8" }, value);
        // An answer a test agent reads, through its fence or its tools, names no test (fence-guard.ts `untold`).
        const reader = fenced ?? toolReader(path, url.searchParams);
        const shown = reader !== undefined && app.agents.record(reader.split(":")[0]!)?.test === true ? untold(value) : value;
        return json(res, 200, shown ?? { ok: true });
      }
      return refuse(app, table, req, res, 404, `No endpoint ${req.method} ${path}.`);
    }
    return await serveWeb(app, path, res);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof PoolError || error instanceof ReactionError || error instanceof LaterError || error instanceof LocalImageError ? error.status : isHostAway(error) ? 503
      : error instanceof NotFound || error instanceof EntryMissing ? 404 : error instanceof EntryExists || error instanceof SkillsStepFailed ? 409
      : error instanceof BadRequest || error instanceof CwdRefused || /^(No |A |An |Dates|around|after|.* is not in (#|Solo "))/.test(message) ? 400 : 500;
    refuse(app, table, req, res, status, message, status === 500 && error instanceof Error ? error.stack : undefined);
  }
}

/**
 * Runs a GET route for a page's live socket (app.ts `SocketRead`), with the headers of the socket's upgrade request, and answers its
 * status and body as `handle` would, or its error.
 */
async function readRoute(table: Route[], path: string, upgrade: IncomingMessage | undefined): Promise<{ status: number; value?: unknown; error?: string }> {
  const url = new URL(path, "http://x");
  const r = url.pathname.startsWith("/api/") ? table.find(route => route.method === "GET" && route.pattern.test(url.pathname)) : undefined;
  if (!r) return { status: 404, error: `No endpoint GET ${url.pathname}.` };
  const match = r.pattern.exec(url.pathname)!;
  const params: Params = {};
  r.keys.forEach((key, i) => (params[key] = decodeURIComponent(match[i + 1]!)));
  const req = { method: "GET", url: `${url.pathname}${url.search}`, headers: upgrade?.headers ?? {} } as IncomingMessage;
  try {
    const value = await r.handler(req, params, url.searchParams, () => Promise.resolve(undefined));
    return { status: 200, value: value instanceof KeptJson ? JSON.parse(value.make().json) : value ?? { ok: true } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: error instanceof NotFound || error instanceof EntryMissing ? 404 : isHostAway(error) ? 503 : 500, error: message };
  }
}

/**
 * Answers a refused or failed /api request and writes one log line with its route, status and reason, which also goes on its request log
 * line as `err`. On 11-04 at 03:09Z three of the owner's sends answered 400 and the page showed Not delivered, while the server logged
 * nothing about them, so the reason was lost.
 */
function refuse(app: App, table: Route[], req: IncomingMessage, res: ServerResponse, status: number, message: string, stack?: string): void {
  const method = req.method ?? "GET";
  const path = new URL(req.url ?? "/", "http://x").pathname;
  const phase = phases.get(req);
  if (phase) phase.err = message.slice(0, 500);
  app.log(`${method} ${routeLabel(table, method, path)} ${path} ${status}: ${stack ?? message}`);
  if (!res.headersSent && !answering(res)) json(res, status, { error: message });
  else res.end();
}

async function serveEntryImage(app: App, path: string, res: ServerResponse): Promise<void> {
  const [, , , thread, entry, index] = path.split("/");
  const got = await app.host.entries(decodeURIComponent(thread!), { before: Number(entry) + 1, limit: 1, conversation: undefined as never });
  let found = got.entries.find(e => e.id === Number(entry));
  if (!found) {
    for (const node of app.threads.tree(decodeURIComponent(thread!))) {
      const child = await app.host.entries(decodeURIComponent(thread!), { conversation: node.id, before: Number(entry) + 1, limit: 1 });
      found = child.entries.find(e => e.id === Number(entry));
      if (found) break;
    }
  }
  const content = found?.model?.[0]?.content;
  const block = Array.isArray(content) ? content[Number(index)] : undefined;
  if (!block || block.type !== "image") throw new NotFound("No such image.");
  res.writeHead(200, { "content-type": block.mimeType, "cache-control": "private, max-age=31536000, immutable" });
  res.end(Buffer.from(block.data, "base64"));
}

/** An image file an agent linked by its path on this box (local-image.ts). */
async function serveLocalImage(path: string, ifNoneMatch: string | undefined, res: ServerResponse, from?: string): Promise<void> {
  let image: LocalImage;
  try {
    image = await readLocalImage(path, ifNoneMatch, from);
  } catch (error) {
    if (error instanceof LocalImageError) return json(res, error.status, { error: error.message });
    throw error;
  }
  // The tag lets a reopen past max-age=60 ask again and get a 304 with no bytes while the file is the same (local-image.ts `LocalImage`).
  const cache = { "cache-control": "private, max-age=60", etag: image.tag };
  if (image.kind === "same") {
    res.writeHead(304, cache);
    return void res.end();
  }
  // An SVG opened on its own is a document; the sandbox keeps any script in it from running as this page.
  if (image.mimeType === "image/svg+xml") res.setHeader("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
  res.writeHead(200, { "content-type": image.mimeType, "content-length": image.bytes.length, ...cache, "x-content-type-options": "nosniff" });
  res.end(image.bytes);
}

/** Each app's built image renditions, kept under its data dir (image-rendition.ts). */
const renditionSets = new WeakMap<App, Renditions>();
function renditionsOf(app: App): Renditions {
  let set = renditionSets.get(app);
  if (!set) renditionSets.set(app, (set = new Renditions(join(app.config.dataDir, "renditions"))));
  return set;
}

/**
 * A link card's image (unfurl.ts): the square thumbnail of the image a linked page names, which the server fetches on the first ask and
 * keeps for good, so the answer keeps for a year in the browser too. A site that answers no image there is a 404, which keeps nothing.
 */
async function serveLinkImage(app: App, src: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const made = await renditionsOf(app).thumb(src, LINK_THUMB_PX, takesWebp(req.headers.accept), () => app.unfurl.image(src)).catch(() => null);
  if (!made) return json(res, 404, { error: "The site answers no image at that address." });
  res.writeHead(200, { "content-type": made.mimeType, "content-length": made.bytes.length, "cache-control": "private, max-age=31536000, immutable", vary: "accept", "x-content-type-options": "nosniff" });
  res.end(made.bytes);
}

/** A local image at the width a post draws it (image-rendition.ts); a GIF or SVG answers as the file itself. */
async function serveLocalRendition(path: string, width: number, req: IncomingMessage, res: ServerResponse, renditions: Renditions, from?: string): Promise<void> {
  let file: SourceFile & { tag: string };
  try {
    file = await localImageFile(path, from);
  } catch (error) {
    if (error instanceof LocalImageError) return json(res, error.status, { error: error.message });
    throw error;
  }
  const webp = takesWebp(req.headers.accept);
  const tag = `${file.tag.slice(0, -1)}-${width}${webp ? "-webp" : ""}"`;
  const cache = { "cache-control": "private, max-age=60", etag: tag, vary: "accept" };
  if (matches(req.headers["if-none-match"], tag)) {
    res.writeHead(304, cache);
    return void res.end();
  }
  const made = await renditions.get(file, width, webp).catch(() => null);
  if (made === null) return json(res, 415, { error: "The file is not the image type its name says." });
  if (!made) return await serveLocalImage(path, undefined, res, from);
  res.writeHead(200, { "content-type": made.mimeType, "content-length": made.bytes.length, ...cache, "x-content-type-options": "nosniff" });
  res.end(made.bytes);
}

/**
 * An upload: an image as any served file, or with `w` at that width (image-rendition.ts), and any other file inline or as a download under
 * the name it was attached with (files.ts). The upload's own bytes never change, so each answer keeps for a year.
 */
async function serveUpload(res: ServerResponse, file: string, query: URLSearchParams, req: IncomingMessage, renditions: Renditions): Promise<void> {
  const ext = extname(file).slice(1).toLowerCase();
  const mimeType = TYPES[`.${ext}`];
  const width = renditionWidth(query.get("w"));
  if (mimeType?.startsWith("image/") && width) {
    const stat = existsSync(file) ? statSync(file) : undefined;
    if (!stat?.isFile()) throw new NotFound("Not found.");
    const webp = takesWebp(req.headers.accept);
    const made = await renditions.get({ path: file, mimeType, size: stat.size, mtimeMs: stat.mtimeMs }, width, webp).catch(() => null);
    if (made) {
      res.writeHead(200, { "content-type": made.mimeType, "content-length": made.bytes.length, "cache-control": "private, max-age=31536000, immutable", vary: "accept" });
      return void res.end(made.bytes);
    }
  }
  if (mimeType?.startsWith("image/")) return serveFile(res, file, true);
  const stat = existsSync(file) ? statSync(file) : undefined;
  if (!stat?.isFile()) throw new NotFound("Not found.");
  res.writeHead(200, { ...uploadHeaders(ext, query.get("name"), query.get("download") === "1"), "content-length": stat.size, "cache-control": "private, max-age=31536000, immutable" });
  createReadStream(file).pipe(res);
}

function serveFile(res: ServerResponse, file: string, immutable = false): void | Promise<void> {
  const stat = existsSync(file) ? statSync(file) : undefined;
  if (!stat?.isFile()) throw new NotFound("Not found.");
  const headers = { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": immutable ? "private, max-age=31536000, immutable" : "no-cache" };
  if (compressibleFile(file)) return sendFileCompressed(res, headers, file, stat);
  res.writeHead(200, headers);
  createReadStream(file).pipe(res);
}

function serveWeb(app: App, path: string, res: ServerResponse): void | Promise<void> {
  const root = app.config.webDir;
  const file = normalize(join(root, path));
  if (file.startsWith(root) && existsSync(file) && statSync(file).isFile()) return serveFile(res, file, path.startsWith("/assets/"));
  const index = join(root, "index.html");
  if (existsSync(index)) {
    return sendCompressed(res, 200, { "content-type": TYPES[".html"]!, "cache-control": "no-cache" }, readFileSync(index));
  }
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
  res.end("apps/chat server is running. Build the web client with `npm run build` in apps/chat/web.\n");
}
