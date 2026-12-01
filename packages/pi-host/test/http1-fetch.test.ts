/**
 * pi-host's fetch goes over HTTP/1.1 (src/http1-fetch.ts), because Node's bundled fetch over HTTP/2 spins forever in native code when a
 * request is aborted right after its body ends (nodejs/node#67363). That held pi-host's loop 13 min on 12-01 and grew it to 105.9 GB.
 *
 * Each case runs a client in a child process against an HTTP/2 TLS server on 127.0.0.1 in this process. The child aborts its POST in
 * the tick after undici calls `end()` on the HTTP/2 stream, before the write that `end()` scheduled. That is the order a socket command
 * can take in pi-host. A held child never runs a timer again, so this process watches its RSS in /proc and kills it at RUNAWAY_MB.
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const FIX = fileURLToPath(new URL("../src/http1-fetch.ts", import.meta.url));
const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
/** A client sits near 70 MB; the spin passed 1 GB in 5.7 s on an idle box. */
const RUNAWAY_MB = 512;
const WATCH_MS = 20_000;
/** Ticks after the result that show a live loop: the timer runs every 100 ms. */
const LIVE_TICKS = 10;

const CLIENT = `
import http2 from "node:http2";
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");
if (process.env.HTTP1_FETCH) await import(process.env.HTTP1_FETCH);
const ac = new AbortController();
let sessions = 0;
const connect = http2.connect;
http2.connect = function (...args) {
  sessions++;
  const session = connect.apply(this, args);
  const request = session.request;
  session.request = function (...rargs) {
    const stream = request.apply(this, rargs);
    const end = stream.end;
    stream.end = function (...eargs) { const out = end.apply(this, eargs); process.nextTick(() => ac.abort()); return out; };
    return stream;
  };
  return session;
};
const reply = fetch("https://127.0.0.1:" + process.argv[2] + "/", { method: "POST", body: "x".repeat(1024), signal: ac.signal })
  .then(res => "status " + res.status, error => error.name);
setTimeout(() => ac.abort(), 200);
console.log("result " + (await reply) + ", http2 sessions " + sessions);
setInterval(() => console.log("tick"), 100);
`;

let dir = "";
let server: http2.Http2SecureServer;
let port = 0;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "http1-fetch-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
  writeFileSync(join(dir, "client.mjs"), CLIENT);
  server = http2.createSecureServer({ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")), allowHTTP1: true });
  server.on("session", session => session.on("error", () => {}));
  server.on("request", (req, res) => {
    req.on("error", () => {});
    req.resume();
    setTimeout(() => { try { res.end("ok"); } catch { /* the client reset it */ } }, 2_000);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});

after(() => {
  server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

interface Run { peakMb: number; output: string; runaway: boolean }

const rssMb = (pid: number): number => {
  try {
    return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) / 1024;
  } catch {
    return 0;
  }
};

function runClient(env: Record<string, string>): Promise<Run> {
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", join(dir, "client.mjs"), String(port)], {
    env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout!.on("data", chunk => { output += chunk; });
  child.stderr!.on("data", chunk => { output += chunk; });
  return new Promise(resolve => {
    let peakMb = 0;
    const done = (runaway: boolean) => {
      clearInterval(watch);
      clearTimeout(stop);
      child.kill("SIGKILL");
      resolve({ peakMb: Math.round(peakMb), output, runaway });
    };
    const watch = setInterval(() => {
      peakMb = Math.max(peakMb, rssMb(child.pid!));
      if (peakMb > RUNAWAY_MB) done(true);
      else if ((output.match(/^tick$/gm) ?? []).length >= LIVE_TICKS) done(false);
    }, 50);
    const stop = setTimeout(() => done(false), WATCH_MS);
  });
}

test("Node's own fetch over HTTP/2 spins in empty DATA frames when the abort follows the body's end (nodejs/node#67363)", async () => {
  const run = await runClient({});
  assert.ok(run.runaway, `the child stayed at ${run.peakMb} MB; if Node fixed nodejs/node#67363, src/http1-fetch.ts can go. Output:\n${run.output}`);
});

test("with http1-fetch.ts, fetch opens no HTTP/2 session and the same abort leaves the loop running", async () => {
  const run = await runClient({ HTTP1_FETCH: FIX });
  assert.ok(!run.runaway, `the child passed ${RUNAWAY_MB} MB. Output:\n${run.output}`);
  assert.match(run.output, /result AbortError, http2 sessions 0\n/);
  assert.ok((run.output.match(/^tick$/gm) ?? []).length >= LIVE_TICKS, `the child's loop stopped after the abort. Output:\n${run.output}`);
});

test("main.ts imports http1-fetch.ts before any other module", () => {
  const first = /^import\s[^\n]*$/m.exec(readFileSync(MAIN, "utf8"))?.[0];
  assert.equal(first, 'import "./http1-fetch.ts";');
});
