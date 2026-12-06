/**
 * Starts the chat server in this process on a free port, on the fixture host or on a real pi-host socket, and gives a plain HTTP and
 * WebSocket client for the specs.
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import type { LiveCommand, LiveEvent } from "../../web/src/lib/api/types.ts";
import { App } from "../../server/app.ts";
import { fixtureConfig, fixtureFolders, readConfig, type WikiEngineConfig } from "../../server/config.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { PiHost } from "../../server/host/pi-host.ts";
import { serve, skillsParts, type SkillsParts } from "../../server/http.ts";
import { seedFixture } from "../../server/fixture/seed.ts";

/**
 * A test run inside a systemd unit inherits its INVOCATION_ID, and a duty helper of a test server would start as a transient unit of the
 * box (server/duty-run.ts `launchHelper`); on 11-22 one ran against a /tmp/apps-chat-test-* data dir. Without it the helper starts as a
 * detached process group, as for any server outside systemd.
 */
delete process.env.INVOCATION_ID;

export interface Running {
  base: string;
  app: App;
  host: FixtureHost | PiHost;
  /** The server's skills parts, which a test's own `serve(s.app, s.parts)` reuses so it starts no second skills DB or scan. */
  parts: SkillsParts;
  get<T = any>(path: string): Promise<T>;
  send<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }>;
  /** `query` goes on the socket's address, such as `?sidebar=rows`, which a page sends (web/src/lib/api/live.svelte.ts). */
  live(query?: string): Promise<LiveClient>;
  close(): Promise<void>;
}

export interface LiveClient {
  events: LiveEvent[];
  /** `after` names the newest post the page holds, as a page that comes back names it. */
  watch(conversation: string, after?: string): void;
  /** Sends any command, as a page's socket does. */
  send(command: LiveCommand): void;
  waitFor<E extends LiveEvent>(match: (event: LiveEvent) => event is E, timeoutMs?: number): Promise<E>;
  waitFor(match: (event: LiveEvent) => boolean, timeoutMs?: number): Promise<LiveEvent>;
  close(): void;
}

/**
 * With `url`, the specs run against a server that already runs there, such as the installed service on :5184. With `dataDir`, the server
 * uses that dir and leaves it on close, so a spec can start a second server on it as a restart. With `host`, it runs on that fixture host as
 * it stands, unseeded, so a restart keeps the threads the first server saw. With `log`, the server's log lines go there. With `wikiEngine`,
 * its `/wiki` routes front that engine (wiki-engine.ts starts one over a temp content root); without it they front a name that never
 * resolves, so no test server reads or writes the box's own wiki. With `scan: false`, its skills DB starts no scan (http.ts `skillsParts`).
 */
export async function start(opts: { real?: boolean; wordMs?: number; url?: string; dataDir?: string; host?: FixtureHost; log?: (line: string) => void; wikiEngine?: WikiEngineConfig; scan?: boolean } = {}): Promise<Running> {
  if (opts.url) return remote(opts.url);
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), "apps-chat-test-"));
  const defaults = readConfig([]);
  const wikiEngine = opts.wikiEngine ?? { ...defaults.wikiEngine, origin: "http://wiki-engine.invalid" };
  // A server on a real pi-host socket reads the box's socket and durable index, and still keeps the fixture's skills inventory and its own
  // review folder: with the box's live ones its skills DB, seeded as "test-box", ran the live scan's removals and wrote 18 failed lines into
  // ~/work/skills-review/moves.jsonl by 11-29. The fixture server keeps the hosts registry it read before (server/config.ts `fixtureConfig`).
  const config = opts.real
    ? { ...defaults, dataDir, port: 0, fixture: false, box: "test-box", wikiEngine, agentsDir: join(dataDir, "agent-folders"), agentRefs: false, skills: fixtureFolders(dataDir).skills, skillsReview: fixtureFolders(dataDir).skillsReview }
    : fixtureConfig(dataDir, { wikiEngine, hostsFile: defaults.hostsFile });

  const host = opts.host ?? (opts.real ? new PiHost(config.socket) : new FixtureHost());
  if (host instanceof FixtureHost && !opts.host) {
    host.wordMs = opts.wordMs ?? 0;
    seedFixture(host, dataDir);
  }
  const app = new App(config, host, opts.log ?? (() => {}));
  // A search waits this long on the test's own Meilisearch before it answers from memory, marked partial and without the thread hits
  // Meilisearch holds. At box load 365 on 12-05 the 1 s of production passed in fixture.test.ts and meili-answer-size.test.ts. A test of
  // that answer sets its own wait.
  app.searchEngine.meiliWaitMs = 60_000;
  await app.start();
  // The comm threads the first thread list read starts making, so no spec races them.
  await app.ensureComms();
  const parts = skillsParts(app.config, app.log, () => app, { scan: opts.scan });
  const server = serve(app, parts);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sockets: WebSocket[] = [];
  return {
    base, app, host, parts, ...client(base, sockets),
    async close() {
      for (const socket of sockets) socket.close();
      server.closeAllConnections();
      server.close();
      // The fixture's skills scanner writes under the data dir, and one still running when the delete below ran failed it with ENOTEMPTY.
      const stopped = parts.stop();
      await app.stop();
      await stopped;
      if (!opts.dataDir) rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function client(base: string, sockets: WebSocket[]) {
  return {
    async get(path: string) {
      const response = await fetch(base + path);
      const body = await response.json();
      if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(body)}`);
      return body;
    },
    async send(method: string, path: string, body?: unknown) {
      const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() };
    },
    async live(query = ""): Promise<LiveClient> {
      const socket = new WebSocket(`${base.replace(/^http/, "ws")}/api/live${query}`);
      sockets.push(socket);
      const events: LiveEvent[] = [];
      const waiters: { match: (event: LiveEvent) => boolean; resolve: (event: LiveEvent) => void }[] = [];
      socket.on("message", data => {
        const event = JSON.parse(String(data)) as LiveEvent;
        events.push(event);
        for (const waiter of [...waiters]) {
          if (waiter.match(event)) {
            waiters.splice(waiters.indexOf(waiter), 1);
            waiter.resolve(event);
          }
        }
      });
      await new Promise(resolve => socket.once("open", resolve));
      return {
        events,
        watch: (conversation: string, after?: string) => socket.send(JSON.stringify({ type: "watch", conversation, ...(after ? { after } : {}) })),
        send: (command: LiveCommand) => socket.send(JSON.stringify(command)),
        waitFor: (match: (event: LiveEvent) => boolean, timeoutMs = 20_000) => {
          const seen = events.find(match);
          if (seen) return Promise.resolve(seen);
          return new Promise<LiveEvent>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`no matching live event in ${timeoutMs} ms`)), timeoutMs);
            waiters.push({ match, resolve: event => { clearTimeout(timer); resolve(event); } });
          });
        },
        close: () => socket.close(),
      } as LiveClient;
    },
  };
}

async function remote(base: string): Promise<Running> {
  const sockets: WebSocket[] = [];
  return {
    base, app: undefined as never, host: undefined as never, parts: undefined as never, ...client(base, sockets),
    async close() {
      for (const socket of sockets) socket.close();
    },
  } as Running;
}

/** Skills parts that start no scan, for a test's own `serve(app, ...)` that does not test the scan (http.ts `skillsParts`). */
export const partsWithNoScan = (app: App): SkillsParts => skillsParts(app.config, app.log, () => app, { scan: false });

export const until = async <T>(read: () => Promise<T>, ok: (value: T) => boolean, timeoutMs = 20_000): Promise<T> => {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > end) throw new Error(`condition not met in ${timeoutMs} ms: ${JSON.stringify(value).slice(0, 400)}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
};
