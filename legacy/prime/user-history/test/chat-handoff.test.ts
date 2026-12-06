// Guards d7's restart minutes on us-metal02: a release restart stopped the chat, and the next one answered the port while its own start held its
// main thread. At 13:02:12Z on 11-08 its main thread ran 93 to 100% busy for 11 s after it listened, the owner's
// api/threads/01a11ba8/duties read took 1.1 s with CI on 47 of 80 cores, and d7 counted the minute dirty; 18 of 133 starts from 11-03 to 11-08
// had a read over 1 s in their first 65 s. A reload now starts the next process beside the running one, which answers until it took over.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { request } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { descendants, serveArgs } from "../src/chat-handoff.ts";

const fixture = fileURLToPath(new URL("./handoff-fixture.ts", import.meta.url));

/** One answer: who gave it, and for the successor whether its start had ended by then; `ms` only goes into a failure message. */
type Answer = { who: string; pid: number; started?: boolean; ms: number };
const ask = (port: number, method = "GET"): Promise<Answer> => new Promise((resolve, reject) => {
  const at = performance.now();
  const req = request({ host: "127.0.0.1", port, path: "/api/x", method, agent: false }, res => {
    let body = "";
    res.on("data", chunk => { body += chunk; });
    res.on("end", () => { try { resolve({ ...JSON.parse(body), ms: performance.now() - at }); } catch (error) { reject(error); } });
  });
  req.on("error", reject);
  req.end(method === "GET" ? undefined : "{}");
});

test("a reload hands the port over: the running chat answers while the successor starts, and the successor answers once it took over", { timeout: 60_000 }, async t => {
  // The fixture's output stays off the runner's pipes, so a successor left behind can never hold the test run open.
  const old = fork(fixture, [], { execArgv: ["--import", "tsx"], env: { ...process.env, FIXTURE_START_MS: "3000" }, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let log = "";
  old.stderr!.on("data", chunk => { log += chunk; });
  t.after(() => {
    old.kill("SIGKILL");
    const successor = Number(/started the successor (\d+)/.exec(log)?.[1]);
    if (successor) try { process.kill(successor, "SIGKILL"); } catch { /* gone */ }
  });
  const { port } = await new Promise<{ port: number }>(resolve => old.once("message", value => resolve(value as { port: number })));
  const exited = new Promise<number | null>(resolve => old.once("exit", code => resolve(code)));
  old.send("go");
  const reads: (Answer & { starting: boolean })[] = [];
  let write: Promise<Answer> | undefined;
  // A deadline well inside the test's 60 s, past the 12 s this took at load 517 on 80 cores, so a failure still prints the log.
  const until = Date.now() + 50_000;
  while (Date.now() < until) {
    const starting = /only answers reads/.test(log) && !/took the port/.test(log);
    const read = { ...await ask(port), starting };
    reads.push(read);
    // A write once the running chat stopped acting waits for the successor's own port and goes there. It runs beside the reads: the successor
    // answers it only between the slices of its busy start, and at load 300 on 80 cores on 12-06 it took 6.2 s, so an awaited write held this
    // loop through the whole start and the running chat answered 1 read in it.
    if (!write && /only answers reads/.test(log)) { write = ask(port, "POST"); write.catch(() => {}); }
    if (read.who === "new" && reads.filter(entry => entry.who === "new").length >= 3) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  // The reads asked while the successor started: the running chat answered them until the successor took the port at the end of its start.
  const during = reads.filter(entry => entry.starting);
  const shown = (entries: Answer[]) => entries.map(entry => `${entry.who}${entry.started === false ? " (starting)" : ""} ${Math.round(entry.ms)} ms`).join(", ");
  assert.ok(during.filter(entry => entry.who === "old").length >= 5, `the running chat answered ${during.length} reads while the successor started\n${log}`);
  // No read waited on the successor's busy start: the successor answered reads only once its start had ended. The time a read took says
  // nothing here, since with 30 copies of this test at load 236 a read the running chat answered before the hand-over began took 1963 ms.
  assert.ok(reads.every(entry => entry.who === "old" || entry.started === true), `no read waited on the successor's busy start: ${shown(reads)}\n${log}`);
  assert.equal((await write)?.who, "new", "a write during the hand-over went to the successor, whose loops run");
  assert.equal(reads.at(-1)!.who, "new", log);
  assert.equal(await exited, 0, "the running chat exits once the successor took the port");
  assert.match(log, /handoff: took the port \d+ s after the server was ready, once its first pass ended/);
});

test("the successor runs the serve's own command line, and a hand-over's process sweep spares the successor and all under it", () => {
  assert.deepEqual(serveArgs(["/home/u/.local/node/bin/node", "/home/u/current/src/chat-service-cli.mjs", "serve", "--port", "5182", ""].join("\u0000")),
    ["/home/u/current/src/chat-service-cli.mjs", "serve", "--port", "5182"]);
  const table = new Map([[11, 10], [12, 10], [13, 12], [14, 11], [20, 1]]);
  assert.deepEqual(descendants(10, 12, table).sort(), [11, 14]);
});
