// A chat stand-in for test/chat-handoff.test.ts: the running chat ("old") and, started by its hand-over, the successor, which holds its main
// thread busy for START_MS as a chat start under CI load does before it may serve.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { drainServer, fenceHandedOver, handOver, handoffParent } from "../src/chat-handoff.ts";
import { peekLatency, timeRead } from "../src/chat-latency.ts";
import { forwardRequest } from "../src/early-shell.ts";

const START_MS = Number(process.env.FIXTURE_START_MS ?? 3000);
/** One stall at the end of the successor's start, after the write the test sends during it opened its latency window. */
const STALL_MS = Number(process.env.FIXTURE_STALL_MS ?? 0);
const busy = (ms: number) => { const until = Date.now() + ms; while (Date.now() < until) { /* the start's own work */ } };
/** `started` tells whether the successor's start had ended when it answered, so a test can tell a read the busy start held from a slow box. */
const answer = (who: string, started?: () => boolean) => (req: IncomingMessage, res: ServerResponse) => {
  req.resume();
  req.on("end", () => { res.end(JSON.stringify({ who, pid: process.pid, method: req.method, started: started?.() })); });
};

const parent = handoffParent();
if (parent) {
  await parent.quiet();
  // A start that throws before it takes the port, as the boards watch's EMFILE did at 06:34:00Z on 12-03.
  if (process.env.FIXTURE_SUCCESSOR_EXIT) process.exit(1);
  let ready!: () => void;
  const firstPass = new Promise<void>(resolve => { ready = resolve; });
  const shell = parent.shell(firstPass, line => process.stderr.write(line + "\n"), async () => true);
  let started = false;
  const serve = answer("new", () => started);
  let wrote!: () => void;
  const firstWrite = new Promise<void>(resolve => { wrote = resolve; });
  const taking = shell.take((req, res) => { timeRead(req, res, "/"); if (req.method !== "GET") wrote(); serve(req, res); }, () => {});
  // The start: seconds of main-thread work in slices, then the first pass ends.
  for (let done = 0; done < START_MS; done += 250) { busy(250); await new Promise(resolve => setImmediate(resolve)); }
  // The stall must come after the write opened the window. Under a release's test load the write reached this process after a 3 s start had
  // ended, and the first line read null (release of 5944367 on 12-03); so the start waits for that write instead of racing it. The loop
  // monitor (20 ms resolution) records a delay only from its second tick, and its first tick is due before this 100 ms timer. The setImmediate
  // after it puts the stall in the check phase, as after a slice, so the monitor's next tick, which records the stall, runs before `ready`.
  if (STALL_MS) { await firstWrite; await new Promise(resolve => setTimeout(resolve, 100)); await new Promise(resolve => setImmediate(resolve)); }
  busy(STALL_MS);
  await new Promise(resolve => setImmediate(resolve));
  started = true;
  ready();
  await taking;
  process.stderr.write(`new ${process.pid} serves\nnew latency ${JSON.stringify(peekLatency() ?? null)}\n`);
  // A successor the test could not stop ends on its own.
  setTimeout(() => process.exit(0), 30_000).unref();
} else {
  let writesTo: ((req: IncomingMessage, res: ServerResponse) => void) | null = null;
  const own = answer("old");
  const server = createServer((req, res) => { if (writesTo && req.method !== "GET") writesTo(req, res); else own(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const fd = (server as unknown as { _handle: { fd: number } })._handle.fd;
  process.send!({ port: (server.address() as { port: number }).port });
  // With FIXTURE_DATA_DIR the real fence (fenceHandedOver) guards that folder, which SIEUN_PI_FENCED_AGENT_DIRS names.
  const dataDir = process.env.FIXTURE_DATA_DIR;
  const writes = async () => {
    const file = await writeFile(join(dataDir!, "outbox.done.json"), "{}").then(() => "ok", (error: { code?: string }) => error.code ?? "error");
    // daemon-write loads the prime-agent package: 4 s of CPU, and 14 s of a start at load 250 on 80 cores. Loaded at the top, each of the two
    // starts in chat-handoff.test.ts paid it, and that test ran past its 60 s under the release's tests on 12-06.
    const { keyedRequest } = await import("../src/daemon-write.ts");
    const daemon = (await keyedRequest({ request: async () => ({ success: true }) } as never, { type: "prompt" }, "x" as never, 1000)).success ? "ok" : "refused";
    return `file ${file}, daemon ${daemon}`;
  };
  process.on("message", () => {
    void handOver({ listenFd: fd, log: line => process.stderr.write(line + "\n"), args: [...process.execArgv, process.argv[1]!],
      quiesce: async () => {},
      fence: async successor => {
        if (!dataDir) return () => {};
        const lift = await fenceHandedOver(successor, dataDir, line => process.stderr.write(line + "\n"));
        process.stderr.write(`fenced: ${await writes()}\n`);
        return lift;
      },
      forwardWrites: port => { writesTo = (req, res) => { port.then(at => forwardRequest(at)(req, res), () => { res.writeHead(502); res.end("{}"); }); }; },
      latency: () => ({ readMs: 1234, read: "api/old-read", loopMs: 5 }),
      finish: () => drainServer(server),
      // The chat asks systemd for a restart here (restartUnit), and answers reads until it stops.
      fail: reason => { void (dataDir ? writes() : Promise.resolve("no fence")).then(wrote => process.stderr.write(`fail: ${reason}; ${wrote}\n`)); } })
      .then(() => { process.disconnect?.(); });
  });
}
