// box.mjs's first lines, run as a real runner that stops at the display check: where its out folder goes and which old profile
// folders it removes. A runner here gets an empty PATH and no BOX_XVFB, so it finds no Xvfb, says so and exits 1 before Chrome.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BOX = new URL("./box.mjs", import.meta.url).pathname;
const NO_XVFB = /no Xvfb on this host/;

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "box-test-"));
  const tmp = path.join(dir, "tmp");
  const home = path.join(dir, "home");
  fs.mkdirSync(tmp);
  fs.mkdirSync(home);
  return { dir, tmp, home, done: () => { spawnSync("chmod", ["-R", "u+w", dir]); fs.rmSync(dir, { recursive: true, force: true }); } };
}

const envFor = ({ tmp, home }, extra = {}) => ({ HOME: home, TMPDIR: tmp, PATH: "", ...extra });

function runBox(env, argv = [process.execPath, BOX]) {
  const r = spawnSync(argv[0], argv.slice(1), { env, encoding: "utf8", timeout: 60_000 });
  return { code: r.status, stderr: r.stderr };
}

const gonePid = () => spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;

test("a runner whose ~/work cannot be written puts its out folder in ~/scratch, else in the temp folder", { skip: process.platform !== "linux" }, () => {
  const s = scratch();
  try {
    fs.mkdirSync(path.join(s.home, "work"), { mode: 0o555 });
    let r = runBox(envFor(s));
    assert.match(r.stderr, NO_XVFB, r.stderr);
    assert.ok(fs.statSync(path.join(s.home, "scratch", "aside-box")).isDirectory());

    fs.rmSync(path.join(s.home, "work"), { recursive: true });
    fs.rmSync(path.join(s.home, "scratch"), { recursive: true });
    fs.chmodSync(s.home, 0o555);
    r = runBox(envFor(s));
    assert.match(r.stderr, NO_XVFB, r.stderr);
    assert.ok(fs.statSync(path.join(s.tmp, "aside-box")).isDirectory());
  } finally {
    s.done();
  }
});

test("a start removes gone runners' profiles of its own pid namespace and keeps another namespace's", { skip: process.platform !== "linux" }, () => {
  const s = scratch();
  try {
    const ns = /\d+/.exec(fs.readlinkSync("/proc/self/ns/pid"))[0];
    const pid = gonePid();
    const own = `aside-box-${ns}-${pid}-aaaaaa`;
    const older = `aside-box-${pid}-bbbbbb`;
    const other = `aside-box-1-${pid}-cccccc`;
    for (const name of [own, older, other]) fs.mkdirSync(path.join(s.tmp, name));
    const r = runBox(envFor(s));
    assert.match(r.stderr, NO_XVFB, r.stderr);
    assert.deepEqual(fs.readdirSync(s.tmp).filter((n) => n.startsWith("aside-box-")).sort(), [other]);
  } finally {
    s.done();
  }
});

test("a runner in another pid namespace keeps its Chrome profile when a runner starts in a new one", { skip: !fs.existsSync("/usr/bin/bwrap") }, async () => {
  const s = scratch();
  // An Xvfb that names no display keeps runner A waiting before Chrome, alive and with its profile folder made.
  const xvfb = path.join(s.dir, "xvfb");
  fs.writeFileSync(xvfb, "#!/bin/sh\nexec sleep 300\n", { mode: 0o755 });
  const sandbox = ["/usr/bin/bwrap", "--dev-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "--die-with-parent", "--"];
  // 40 short children first, so A's pid in its namespace is above the pids of B's own threads in a fresh one.
  const a = spawn(sandbox[0], [...sandbox.slice(1), "/bin/sh", "-c", `i=0; while [ $i -lt 40 ]; do /bin/true; i=$((i+1)); done; "${process.execPath}" "${BOX}"; exit $?`],
    { env: envFor(s, { BOX_XVFB: xvfb, PATH: "/usr/bin:/bin" }), stdio: ["pipe", "ignore", "pipe"] });
  try {
    const profiles = () => fs.readdirSync(s.tmp).filter((n) => n.startsWith("aside-box-"));
    for (let i = 0; i < 200 && profiles().length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    const [mine] = profiles();
    assert.ok(mine, "runner A made no profile folder");
    const r = runBox(envFor(s), [...sandbox, process.execPath, BOX]);
    assert.match(r.stderr, NO_XVFB, r.stderr);
    assert.ok(fs.existsSync(path.join(s.tmp, mine)), `runner B removed live runner A's ${mine}`);
  } finally {
    a.kill("SIGKILL");
    await new Promise((r) => (a.exitCode !== null || a.signalCode ? r() : a.on("exit", r)));
    s.done();
  }
});

const XVFB = path.join(os.homedir(), ".local/opt/xvfb/usr/bin/Xvfb-localxkb");
const hasXvfb = process.platform === "linux" && (fs.existsSync(XVFB) || (process.env.PATH || "").split(":").some((d) => d && fs.existsSync(path.join(d, "Xvfb"))));

const descendants = (root) => {
  const kids = new Map();
  for (const line of spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" }).stdout.trim().split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
  }
  const all = [];
  for (let at = [root]; at.length; at = at.flatMap((p) => kids.get(p) ?? [])) all.push(...at);
  return all.slice(1);
};
const running = (pid) => { try { return fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(")").pop().trim()[0] !== "Z"; } catch { return false; } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 12-05: two runners that Mac jobs started over tailscale ssh ran 56 and 48 h with Xvfb and Chrome after both jobs were removed,
// because tailscaled still held each ssh session, so stdin stayed open with nobody writing to it.
test("a runner whose stdin stays open but silent exits with its Xvfb and Chrome, and pings keep it up", { skip: !hasXvfb }, async () => {
  const s = scratch();
  const box = spawn(process.execPath, [BOX], { env: { ...process.env, TMPDIR: s.tmp, BOX_SILENT_MS: "10000" }, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  box.stdout.on("data", (d) => { out += d; });
  box.stderr.on("data", (d) => { err += d; });
  const exited = new Promise((r) => box.on("exit", (code) => r(code)));
  box.stdin.on("error", () => {});
  try {
    box.stdin.write(JSON.stringify({ id: 1, code: "await openTab('about:blank'); console.log(tabs.length)" }) + "\n");
    for (let i = 0; i < 60 && !out.includes("\n"); i++) {
      box.stdin.write('{"ping":1}\n');
      await wait(1000);
    }
    assert.equal(out, '{"id":1,"out":"1"}\n', err);
    const kids = descendants(box.pid);
    const names = spawnSync("ps", ["-o", "args=", "-p", kids.join(",")], { encoding: "utf8" }).stdout;
    assert.match(names, /Xvfb/);
    assert.match(names, /chrome/);

    for (let i = 0; i < 15; i++) {
      box.stdin.write('{"ping":1}\n');
      await wait(1000);
    }
    assert.equal(box.exitCode, null, `a runner pinged every second for 15 s exited: ${err}`);
    assert.equal(out.trim().split("\n").length, 1, "a ping got a reply");

    const code = await Promise.race([exited, wait(30_000).then(() => "still running")]);
    assert.equal(code, 0, err);
    assert.match(err, /no line on stdin for \d+ s/);
    for (let i = 0; i < 50 && kids.some(running); i++) await wait(100);
    assert.deepEqual(kids.filter(running), []);
    assert.deepEqual(fs.readdirSync(s.tmp).filter((n) => n.startsWith("aside-box-")), []);
  } finally {
    box.kill("SIGKILL");
    box.stdin.destroy();
    s.done();
  }
});
