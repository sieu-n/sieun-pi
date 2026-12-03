/**
 * apps/chat's server: `node --import tsx server/main.ts [--port 5184] [--data-dir ~/.pi/agent/chat] [--socket <pi-host socket>] [--fixture]`.
 * With --fixture it runs on a seeded fake host and data dir, with no pi-host, so pages build and test before the real host is wired.
 */
// First, so every fetch in this process goes over HTTP/1.1 (utils/http1-fetch/http1-fetch.mjs, nodejs/node#67363).
import "../../../utils/http1-fetch/http1-fetch.mjs";
import { mkdtempSync } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { App, storeUsageOf } from "./app.ts";
import { flushSync, onWriteError, seal } from "./disk.ts";
import { fixtureFolders, readAgentHosts, readConfig, type Config } from "./config.ts";
import { FixtureHost } from "./host/fixture.ts";
import { MultiHost, type Box } from "./host/multi-host.ts";
import { PiHost } from "./host/pi-host.ts";
import { RelayHost } from "./host/relay-host.ts";
import type { Host } from "./host/types.ts";
import { projectList } from "./projects.ts";
import { drain, lingerForwarding, passOn, serve, skillsParts, windDown, WRITE_WAIT_MS } from "./http.ts";
import { seedFixture } from "./fixture/seed.ts";
import { warmPrompts } from "./agent-prompt.ts";
import { HeapSampler } from "./heap-report.ts";
import { StallProfiler } from "../../../packages/pi-host/src/stall-profile.ts";
import { egressLogsFlushed } from "../../../packages/pi-host/src/durable/fence-log.ts";
import { WikiEngine } from "./wiki/engine.ts";
import { WikiPageList } from "./wiki/pages.ts";
import { boostBeforeStop, DataLock, handOverOnHangup, keepUnitEnv, listening, reclaimMain, startWatchdog, systemdEnv, takeFromStray, tellSystemd } from "./handoff.ts";

const loadedMs = Math.round(performance.now());
/** How long a successor waits for its first skills ingest before the running server stops (a hand-over's whole load gets LOAD_MS, 60 s). */
const INGEST_WAIT_MS = 20_000;
const config = readConfig();
// The heap sampler starts before the app reads its state, so what the state holds is in its samples (heap-report.ts).
const heapSampler = config.fixture ? undefined : new HeapSampler();
const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
onWriteError(log);
process.on("exit", () => {
  app?.records.flushSync();
  app?.chatDb.flushSync();
  flushSync();
});
let app: App | undefined;
let stopping: Promise<string | undefined> | undefined;
const stopApp = () => (stopping ??= app ? app.stop().catch(() => undefined) : Promise.resolve(undefined));
/**
 * A hand-over's stop: the app keeps its pi-host client for the reads it still finishes, and every later write is dropped before the lock
 * moves. Returns the time of each step of the app's stop.
 */
const handOverStop = async (): Promise<string | undefined> => {
  // The successor runs the skills scans from now on; a scan here would ingest into chat.sqlite beside it.
  skills.skills.stop();
  const steps = await (stopping ??= app ? app.stop({ keepHost: true }).catch(() => undefined) : Promise.resolve(undefined));
  seal("this server handed the data dir to its successor");
  return steps;
};
let server: ReturnType<typeof serve> | undefined;
const shutdown = async () => {
  if (server) log(`stop: ${await drain(server)}`);
  await stopApp();
  await egressLogsFlushed();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
if (config.fixture && !process.argv.includes("--data-dir")) config.dataDir = mkdtempSync(join(tmpdir(), "apps-chat-fixture-"));
if (config.fixture) Object.assign(config, fixtureFolders(config.dataDir));
keepUnitEnv();
const port = listening();
const lock = new DataLock(join(config.dataDir, "server.lock"));
const takeLock = (held = lock.take()) => {
  if (!held) return;
  log(`data dir: ${held}; this server does not serve it and exits`);
  process.exit(1);
};
// A start of the unit ends a server of this data dir that systemd lost track of (handoff.ts takeFromStray); any other start exits on a held lock.
if (!port.predecessor) takeLock(port.fd !== null && systemdEnv().NOTIFY_SOCKET ? await takeFromStray(lock, config.dataDir, log) : lock.take());
// The skills DB's first ingest runs before the port is taken, and for a successor while the old server still serves (http.ts skillsParts).
const skillsAt = performance.now();
const skills = skillsParts(config, log, () => app);
// Each release starts a new process, and its first Wiki view open waited 230 to 650 ms on the engine on 11-24 (~/work/wiki-page-list/report.md).
const wikiPages = new WikiPageList(new WikiEngine(config.wikiEngine));
if (!config.fixture) void wikiPages.get("").catch(() => undefined);
// A successor reads the usage snapshot while the server it follows still answers, so no call after the listen pays its parse (usage-store.ts
// `prepare`).
const storeUsage = storeUsageOf(config, log);
void storeUsage?.prepare();
await skills.ready;
// A successor lets its first ingest end before the running server stops: on 11-29 at 14:34Z one held chat.sqlite's write lock 2,756 ms
// while the running server's stop waited for it to commit its last writes, so calls waited in the socket's queue 2,897 ms. A fresh start
// listens first and ingests behind it. The bound only ends a wait for an ingest that hangs.
if (port.predecessor) await Promise.race([skills.ingested, new Promise(resolve => setTimeout(resolve, INGEST_WAIT_MS).unref())]);
const skillsMs = Math.round(performance.now() - skillsAt);
// The stall profiler's first start holds the loop 0.3 to 0.8 s (http.ts `serve`); a successor takes it while the old server still serves.
const profilerAt = performance.now();
const stallProfiler = config.fixture ? undefined : new StallProfiler();
const profilerMs = Math.round(performance.now() - profilerAt);
// A successor reads the data dir only once the server it follows stopped and wrote its files (server/handoff.ts).
// systemd's ExecReload sends SIGHUP to the main process, which a successor is from its MAINPID= on; until it serves, a reload is left out.
const earlyHangup = () => log("handoff: a reload came before this process took the port; it is left out");
if (port.predecessor) process.on("SIGHUP", earlyHangup);
const boostAt = performance.now();
if (port.predecessor) {
  try {
    await boostBeforeStop(log);
  } catch (error) {
    // The running server still serves and still is the main process, so this successor only ends.
    log(`systemd-notify: ${error instanceof Error ? error.message : String(error)}; this process exits`);
    process.exit(1);
  }
}
const boostMs = Math.round(performance.now() - boostAt);
const waitedAt = performance.now();
if (port.predecessor) {
  if ((await port.predecessor.stopped()) === "gone") log("handoff: the running server ended before its stop; this process takes the data dir");
  takeLock();
  // A fixture successor can start this much later, so a spec has time to call the old server in the window (test/server/handoff.test.ts).
  const late = config.fixture ? Number(process.env.APPS_CHAT_FIXTURE_START_MS ?? 0) : 0;
  if (late > 0) await new Promise(resolve => setTimeout(resolve, late));
}
const waitedMs = Math.round(performance.now() - waitedAt);
/**
 * One `Host` per box with an agent relay in the hosts registry, and the local pi-host socket for this box until its own relay is listed
 * there, behind one `MultiHost`.
 */
function boxes(config: Config): Host {
  const relays: Box[] = readAgentHosts(config.hostsFile, config.box, log).map(h => ({
    box: h.box, label: h.label, host: new RelayHost({ box: h.box, url: h.url, token: h.token, dataDir: config.dataDir, chatPort: config.port, log }),
  }));
  const all = relays.some(b => b.box === config.box) ? relays : [{ box: config.box, label: config.box, host: new PiHost(config.socket, log) }, ...relays];
  const projects = projectList(config);
  return new MultiHost(config.box, all, config.dataDir, {
    box: config.box, platform: platform(), home: homedir(), projects: projects.projects.map(p => p.path), agentsDir: config.agentsDir,
  }, log);
}

const host = config.fixture ? new FixtureHost() : boxes(config);
if (config.fixture) seedFixture(host as FixtureHost, config.dataDir, Date.now(), config.box);
const startAt = performance.now();
app = new App(config, host, log, { storeUsage });
app.heapSampler = heapSampler;
const builtMs = Math.round(performance.now() - startAt);
const started = await app.start({ loops: false });
// A fixture server fills its own search index at once, so its first search does not wait for it.
if (config.fixture) void app.searchEngine.start().catch(() => undefined);
const servedAt = performance.now();
const http = (server = serve(app, skills, wikiPages, stallProfiler));
warmPrompts(app);
const routesMs = Math.round(performance.now() - servedAt);
const fd = port.fd;
await new Promise<void>(resolve => (fd === null ? http.listen(config.port, config.listen, resolve) : http.listen({ fd }, resolve)));
log(`apps/chat on http://${config.listen}:${config.port}${fd === null ? "" : ` through fd ${fd}`} (${config.fixture ? "fixture" : `pi-host ${config.socket}`}, data ${config.dataDir}); ` +
  `modules ${loadedMs} ms, skills ${skillsMs} ms, stall profiler ${profilerMs} ms${port.predecessor ? `, main process and core scope ${boostMs} ms, the old server's stop ${waitedMs} ms` : ""}, state and start ${Math.round(performance.now() - startAt)} ms (state read ${builtMs} ms: ${app!.readParts}; ${started}, routes ${routesMs} ms)`);
// The loops start once the queued calls had their answers, and after cpu-protect.py's next 2 s pass (INTERVAL_S) moved this process into the
// unit's core scope, where their scan of every room's posts runs at its weight.
setTimeout(() => { if (!stopping) log(`loops: started in ${app!.startLoops()} ms`); }, 2000);
// A line a minute after the listen with what that minute cost the loop thread: late server lines of 11-29 put most loop stalls of the
// evening within a minute of a start (room and agent summaries, thread list refresh and save, hello builds).
const minuteCpu = process.threadCpuUsage();
setTimeout(() => {
  const cpu = process.threadCpuUsage(minuteCpu);
  const w = app!.threads.summaryWork;
  log(`first minute: the loop thread ran ${Math.round((cpu.user + cpu.system) / 1000)} ms on CPU; the summaries were dropped whole ` +
    `${w.records} times by agent record saves and ${w.state} by thread kind saves, ${w.hosts} boxes went away or came back, and ${w.built} rows took ${Math.round(w.ms)} ms`);
}, 60_000).unref();
if (!port.predecessor) {
  try {
    await tellSystemd(false, log);
  } catch (error) {
    log(`systemd-notify: ${error instanceof Error ? error.message : String(error)}; this process exits`);
    process.exit(1);
  }
}
const quiet = startWatchdog(log);
// A live socket the old server held in its window comes here with the request it read, which this server's parser reads again.
port.predecessor?.taken((raw, socket) => {
  socket.unshift(raw);
  http.emit("connection", socket);
  socket.resume();
});
process.off("SIGHUP", earlyHangup);
if (fd !== null) handOverOnHangup({ fd, server: http, drain: server => drain(server, WRITE_WAIT_MS, "forward"), passOn: () => passOn(http), linger: () => lingerForwarding(http), windDown: on => windDown(http, on), stop: handOverStop, unlock: () => lock.release(), quiet, log, exit: code => process.exit(code), reclaim: () => reclaimMain(log) });
