/**
 * A pi-host restart makes its box's link go away once and come back once. A run's row carries its box's link
 * (`hostState` "away" with `hostSeenAt`, server/agents.ts `hostFields`), so each change of the link changed every row of the box. At the
 * 12-01 11:39:46Z pi-host restart on us-metal02 the server's `job` count went from 322 events, 194 KB to 51,791 events, 32,627 KB in 5
 * minutes: the 7,361 job rows of the box, 4.29 MB, went to each page about 7 times (~/work/p466-mac-memory/times-event/measure.md).
 *
 * Part of it was the link itself: while pi-host restarted, its relay took the chat server's link each second, said hello with pi-host
 * down and closed it (components/prime-relay/agents/link.ts), and the server read each such hello as the link up (server/host/relay-host.ts),
 * so the box went up and away 5 times in 4 s, and each change ran a thread list read (server/app.ts `onLink`).
 *
 * Here an agent on the box "mac" holds JOBS jobs, behind a fake relay (test/server/fake-relay.ts).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/box-link-events.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { App } from "../../server/app.ts";
import { fixtureFolders, readConfig } from "../../server/config.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { MultiHost } from "../../server/host/multi-host.ts";
import { RelayHost } from "../../server/host/relay-host.ts";
import type { LinkState } from "../../server/host/relay-host.ts";
import { serve } from "../../server/http.ts";
import type { AgentSummary, LiveEvent } from "../../web/src/lib/api/types.ts";
import { FakeRelay } from "./fake-relay.ts";
import { until } from "./helpers.ts";

const TOKEN = "test-token";
/** The jobs of the agent on the Mac. */
const JOBS = 300;
/** The links the relay takes and closes with pi-host down, as it did 4 times in 4 s at the 11:39:46Z restart. */
const DOWN_HELLOS = 4;

let dataDir: string;
let relay: FakeRelay;
let remote: RelayHost;
let app: App;
let server: ReturnType<typeof serve>;
let base: string;
let agent: AgentSummary;
const sockets: WebSocket[] = [];

/** A page's socket, with every event it got and its JSON length. */
interface Socket { events: { event: LiveEvent; chars: number }[] }

async function live(query: string): Promise<Socket> {
  const socket = new WebSocket(`${base.replace(/^http/, "ws")}/api/live${query}`);
  sockets.push(socket);
  const out: Socket = { events: [] };
  socket.on("message", data => {
    const text = String(data);
    out.events.push({ event: JSON.parse(text) as LiveEvent, chars: text.length });
  });
  await new Promise(resolve => socket.once("open", resolve));
  await until(async () => out.events.some(e => e.event.type === "hello"), Boolean);
  return out;
}

const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  assert.ok(response.ok, `${method} ${path}: ${response.status}`);
  return await response.json() as T;
};

/** The events from index `from` on, as "<n> <type>" and their characters. */
function tally(socket: Socket, from: number): { kinds: Map<string, { n: number; chars: number }>; chars: number } {
  const kinds = new Map<string, { n: number; chars: number }>();
  let chars = 0;
  for (const { event, chars: c } of socket.events.slice(from)) {
    const kind = kinds.get(event.type) ?? { n: 0, chars: 0 };
    kind.n += 1;
    kind.chars += c;
    kinds.set(event.type, kind);
    chars += c;
  }
  return { kinds, chars };
}
const shown = (t: ReturnType<typeof tally>): string => [...t.kinds].map(([type, k]) => `${k.n} ${type} (${k.chars})`).join(", ") || "none";

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "apps-chat-box-link-"));
  const config = { ...readConfig([]), dataDir, port: 0, fixture: true, box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json") };
  const local = new FixtureHost();
  local.wordMs = 0;
  relay = new FakeRelay("mac", TOKEN);
  await relay.listening;
  // The relay's own redial wait is 1 s; a shorter one keeps the test short and leaves each link's change apart from the next.
  remote = new RelayHost({ box: "mac", url: relay.url, token: TOKEN, dataDir, redialWait: () => 100 });
  const host = new MultiHost("test-box", [{ box: "test-box", label: "metal", host: local }, { box: "mac", label: "Mac", host: remote }], dataDir,
    { box: "test-box", platform: "linux", home: config.home, projects: config.projects, agentsDir: config.agentsDir });
  app = new App(config, host, () => {});
  await app.start();
  server = serve(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await until(async () => remote.state().state, state => state === "up");
  agent = await call<AgentSummary>("POST", "/api/agents", { name: "Mac agent", host: "mac" });
  const work = relay.host.threadsById.get(agent.thread)!;
  for (let i = 0; i < JOBS; i++) relay.host.addChild(work, 1, `mac job ${i}`, Date.now() - (JOBS - i) * 1000);
  await until(async () => (await call<AgentSummary[]>("GET", "/api/jobs?archived=1")).filter(j => j.agent?.id === agent.id).length, n => n === JOBS);
});

after(async () => {
  for (const socket of sockets) socket.close();
  server.closeAllConnections();
  server.close();
  await app.stop();
  await relay.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("while the box's pi-host restarts, its relay's hellos that say pi-host is down leave the link away, so the box goes away once and back once", async t => {
  const page = await live("?sidebar=rows&times=ids");
  const from = page.events.length;
  const changes: LinkState["state"][] = [];
  remote.onLink(link => changes.push(link.state));
  relay.piHostDown = "connect ENOENT /run/user/1001/pi-host/host.sock";
  relay.drop();
  await until(async () => relay.downHellos, n => n >= DOWN_HELLOS);
  relay.piHostDown = undefined;
  await until(async () => remote.state().state, state => state === "up");
  await app.threads.refresh();
  await app.threads.refresh();
  const sent = tally(page, from);
  t.diagnostic(`${relay.downHellos} hellos with pi-host down; link changes ${changes.join(", ")}; page got ${sent.chars} characters: ${shown(sent)}`);
  assert.deepEqual(changes, ["away", "up"], "one change away and one back");
  const jobs = sent.kinds.get("job")?.n ?? 0;
  assert.ok(jobs <= 2 * JOBS, `${jobs} job events for ${JOBS} jobs: each hello with pi-host down sent the box's rows again`);
});
