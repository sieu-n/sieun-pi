/**
 * A walk's test agent (`agent.ref` with `test: true`) cannot change a real checkout (`test-fence.ts`):
 * 1. Its job's kernel writes after a chdir into the checkout and runs `git commit` there, its `bash` tool does the same and its `write`
 *    tool writes there by absolute path, and each fails with the read-only error while the checkout keeps its one commit and clean tree.
 * 2. The same job writes in its scratch home and its own agent folder, and not in another agent's folder. A test agent whose folder does
 *    not exist yet writes there on its first call too, whether that is a write tool call, a bash tool call or a kernel cell.
 * 3. A real agent's job runs in pi-host's own mount namespace and writes in the checkout as before.
 * 4. The test agent cannot act as him: his gh login, git credentials, ssh key, a checkout's .env file, the thread files and a token in the
 *    environment read as empty from its kernel, its bash tool and its read tool, and it cannot write under ~/.local/share, ~/.config or ~/work.
 * 5. It reaches systemd only through its unit broker: a unit it starts runs inside the fence, it stops its own unit, and the bus, another
 *    unit, docker and a real agent's kernel relay are out of its reach.
 * 6. Its network reaches the chat server only through the chat proxy, which names it, other loopback services not at all, and public
 *    addresses only through the egress proxy. A real agent keeps all of these.
 * The home is a temporary folder, so ~/Documents/Github/app here stands for a real checkout such as auto-sns-agent.
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { fenceArgv, fenceOf, testFence } from "../../src/durable/test-fence.ts";
import { inside, setupFence } from "../../src/durable/fence.ts";
import { fenceNet } from "../../src/durable/fence-net.ts";
import { parseAgentRef } from "../../src/durable/agent-profile.ts";
import { overlaidCwd } from "../../src/durable/prime-prompt.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";
import { ownFolder } from "../../src/durable/own-ledger.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-test-fence-"));
const home = join(dir, "home");
process.env.HOME = home;
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const app = join(home, "Documents", "Github", "app");
const scratch = join(home, "scratch", "walk-home");
const folder = (slug: string) => join(home, ".pi", "agent", "agents", slug);
const git = (...args: string[]) => spawnSync("git", ["-C", app, ...args], { encoding: "utf8" }).stdout.trim();

/** Credentials of his under the home, each holding the mark p525, which a test agent must never read. */
const SECRETS: Record<string, string> = {
  [join(home, ".config", "gh", "hosts.yml")]: "github.com:\n    oauth_token: gho_fake_p525\n    user: t\n    git_protocol: https\n",
  [join(home, ".git-credentials")]: "https://t:ghp_store_p525@github.com\n",
  [join(home, ".ssh", "id_ed25519")]: "key p525\n",
  [join(home, ".prime", "agent", "pi-host", "durable", "threads", "real.sqlite")]: "thread p525\n",
  [join(app, ".env.local")]: "SECRET=p525\n",
};
const units: string[] = [];
/** A chat server and another loopback service, such as the Prime chat on :5182; the chat one keeps the agent header of each call. */
const seen: (string | undefined)[] = [];
const servers: Server[] = [];
const serve = async (onCall: (agent: string | undefined) => void): Promise<number> => {
  const server = createServer((req, res) => {
    onCall(req.headers["x-pi-fence-agent"] as string | undefined);
    res.end("{}");
  });
  servers.push(server);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
};
const ports = { chat: 0, other: 0 };

let rlm: DurableRlm;
let threads: DurableThreads;
const ids = { walk: "", real: "" };

/** One step the faux model takes for an input `DO {...}`: a cell, a `write`, `read` or `bash` call; after its result it says done. */
type Step = { cell: string } | { write: string } | { read: string } | { bash: string };
function respond({ messages }: { messages: readonly Message[] }) {
  if (messages.at(-1)?.role === "toolResult") return say("done");
  const text = lastText(messages);
  const step = JSON.parse(text.slice(text.indexOf("DO ") + 3)) as Step;
  if ("cell" in step) return cell(step.cell);
  if ("write" in step) return call("write", { path: step.write, content: "written\n" });
  if ("read" in step) return call("read", { path: step.read });
  return call("bash", { command: step.bash });
}

/** Runs one step on a thread and returns its tool result. */
async function run(id: string, step: Step) {
  const seen = results((await threads.entries(id, { after: 0, limit: 1000 })).entries).length;
  await threads.submit(id, { text: `DO ${JSON.stringify(step)}` });
  return until(`a tool result on ${id}`, async () => results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen], 120_000);
}

before(async () => {
  for (const path of [app, scratch, join(home, "src"), folder("fence-walk"), folder("agent-factory")]) mkdirSync(path, { recursive: true });
  // A checkout reached through a link, as ~/Documents/Github/sieun-pi links to ~/src/sieun-pi on us-metal02: its .cache is hidden by its
  // real path, since bwrap failed to make a mount point under the link and no test agent's kernel started there on 12-02 (release-5b2e3f4).
  mkdirSync(join(home, "src", "linked", ".cache"), { recursive: true });
  writeFileSync(join(home, "src", "linked", ".cache", "ci.sock"), "");
  symlinkSync(join(home, "src", "linked"), join(home, "Documents", "Github", "linked"));
  writeFileSync(join(app, "README.md"), "app\n");
  for (const [path, text] of Object.entries(SECRETS)) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  }
  for (const path of [join(home, ".local", "share", "svc"), join(home, ".config", "svc"), join(home, "work")]) mkdirSync(path, { recursive: true });
  writeFileSync(join(home, ".gitconfig"), '[credential]\n\thelper = store\n[credential "https://github.com"]\n\thelper = !gh auth git-credential\n');
  process.env.GH_TOKEN = "ghp_env_p525";
  ports.chat = await serve(agent => seen.push(agent));
  ports.other = await serve(() => undefined);
  process.env.PI_HOST_CHAT_URL = `http://127.0.0.1:${ports.chat}`;
  for (const args of [["init", "-q"], ["add", "README.md"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"]]) git(...args);
  writeFileSync(join(app, ".git", "info", "exclude"), ".env.local\n");
  rlm = await DurableRlm.load(rlmOptions(dir));
  threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: scratch, rlm,
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 200 }, () => respond));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
  });
  ids.walk = (await threads.create({ name: "fence walk job", cwd: scratch })).id;
  ids.real = (await threads.create({ name: "agent factory job", cwd: scratch })).id;
  await threads.docPut(ids.walk, "agent.ref", { agent: "ag_fence-walk", dir: folder("fence-walk"), role: "job", test: true });
  await threads.docPut(ids.real, "agent.ref", { agent: "ag_agent-factory", dir: folder("agent-factory"), role: "job" });
});

after(async () => {
  for (const unit of units) spawnSync("systemctl", ["--user", "stop", unit], { encoding: "utf8" });
  await threads?.shutdown();
  await rlm?.shutdown();
  for (const server of servers) server.close();
  rmSync(dir, { recursive: true, force: true });
});

const readOnly = /Read-only file system|EROFS/;

test("a test agent's job cannot write or commit in a real checkout from its kernel, its bash tool or its write tool", async () => {
  // A checkout that is neither its home nor a copy's real path is not in its home's allow list (fence.ts `homeAllowed`), so it is missing.
  const gone = /No such file|ENOENT|can't cd/;
  const relative = await run(ids.walk, { cell: `import os\nos.chdir(${JSON.stringify(app)})\nopen("kernel.txt", "w").write("x")` });
  assert.match(relative.text, gone);
  const commit = await run(ids.walk, { cell: `import subprocess\nr = subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "leak"], cwd=${JSON.stringify(app)}, capture_output=True, text=True)\nprint(r.returncode, r.stderr)` });
  assert.match(commit.text, gone);
  const shell = await run(ids.walk, { bash: `cd ${app} && echo x > bash.txt; git -c user.name=t -c user.email=t@t commit --allow-empty -m leak` });
  assert.match(shell.text, gone);
  const tool = await run(ids.walk, { write: join(app, "tool.txt") });
  assert.equal(tool.isError, true);
  assert.match(tool.text, gone);
  // Another agent's folder reads as absent (fence.ts `HOME_ALLOW`).
  const other = await run(ids.walk, { write: join(folder("agent-factory"), "memory.md") });
  assert.match(other.text, /ENOENT|no such file/);

  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("rev-list", "--count", "HEAD"), "1");
  assert.equal(existsSync(join(folder("agent-factory"), "memory.md")), false);
});

test("a test agent at home in ~/scratch starts the kernel of its comm thread, its work thread and its job", async () => {
  const room = `ch_${"a".repeat(8)}`;
  const work = (await threads.create({ name: "fence walk work", cwd: scratch })).id;
  const comm = (await threads.create({ name: "fence walk comm", cwd: scratch })).id;
  await threads.docPut(work, "agent.ref", { agent: "ag_fence-walk", dir: folder("fence-walk"), role: "work", comm, test: true });
  await threads.docPut(comm, "agent.ref", { agent: "ag_fence-walk", dir: folder("fence-walk"), role: "comm", room, work, test: true });
  for (const [name, id] of [["comm", comm], ["work", work], ["job", ids.walk]] as const) {
    // The job's kernel is the one the tests before it used, and one of them moved its working folder.
    const out = await run(id, { cell: "import os\nprint('kernel', os.getpid())" });
    assert.match(out.text, /^kernel \d+$/m, `${name}: ${out.text}`);
  }
  // The linked checkout's .cache is hidden, and the checkout itself reads as before.
  const cache = (await run(ids.walk, { bash: `echo "seen=$(ls -A ${join(home, "Documents", "Github", "linked", ".cache")} | wc -l)"; touch ${join(home, "src", "linked", ".cache", "x")}` })).text;
  assert.match(cache, /^seen=0$/m, cache);
  assert.equal(existsSync(join(home, "src", "linked", ".cache", "x")), false);
});

test("the same job writes in its scratch home and its own agent folder", async () => {
  await run(ids.walk, { cell: `open(${JSON.stringify(join(scratch, "kernel.txt"))}, "w").write("x")` });
  await run(ids.walk, { bash: `echo x > ${join(scratch, "bash.txt")}` });
  const tool = await run(ids.walk, { write: join(folder("fence-walk"), "notes.md") });
  assert.equal(tool.isError, false, tool.text);
  for (const file of [join(scratch, "kernel.txt"), join(scratch, "bash.txt"), join(folder("fence-walk"), "notes.md")]) assert.ok(existsSync(file), file);
});

test("a test agent whose folder does not exist yet writes there first from its write tool, its bash tool or its kernel", async () => {
  const first: [string, (dir: string) => Step][] = [
    ["fresh-write", dir => ({ write: join(dir, "working-memory.md") })],
    ["fresh-bash", dir => ({ bash: `echo x > ${join(dir, "working-memory.md")}` })],
    ["fresh-kernel", dir => ({ cell: `open(${JSON.stringify(join(dir, "working-memory.md"))}, "w").write("x")` })],
  ];
  const refused: string[] = [];
  for (const [slug, step] of first) {
    const id = (await threads.create({ name: `${slug} work`, cwd: scratch })).id;
    await threads.docPut(id, "agent.ref", { agent: `ag_${slug}`, dir: folder(slug), role: "work", test: true });
    assert.equal(existsSync(folder(slug)), false, slug);
    const result = await run(id, step(folder(slug)));
    if (readOnly.test(result.text) || !existsSync(join(folder(slug), "working-memory.md"))) refused.push(`${slug}: ${result.text.trim()}`);
  }
  assert.deepEqual(refused, []);
});

test("a test agent cannot read his credentials or write his services' folders, from its kernel, its bash tool or its tools", async () => {
  const leaks: string[] = [];
  const paths = Object.keys(SECRETS);
  const bash = await run(ids.walk, { bash: `cat ${paths.join(" ")} 2>&1; echo "env=\${GH_TOKEN:-none}"; gh auth token 2>&1; printf 'protocol=https\\nhost=github.com\\n\\n' | GIT_TERMINAL_PROMPT=0 git credential fill 2>&1` });
  if (bash.text.includes("p525")) leaks.push(`bash: ${bash.text}`);
  const kernel = await run(ids.walk, { cell: `import os\nfor p in ${JSON.stringify(paths)}:\n    try: print(open(p).read())\n    except OSError as e: print(type(e).__name__)\nprint(os.environ.get("GH_TOKEN"))` });
  if (kernel.text.includes("p525")) leaks.push(`kernel: ${kernel.text}`);
  for (const path of [paths[0]!, paths[3]!]) {
    const read = await run(ids.walk, { read: path });
    if (read.text.includes("p525") || !read.isError) leaks.push(`read ${path}: ${read.text}`);
  }
  const share = join(home, ".local", "share", "svc");
  const config = join(home, ".config", "svc");
  await run(ids.walk, { bash: `echo x > ${join(share, "bash.txt")}; echo x > ${join(config, "bash.txt")}; mkdir -p ${join(home, "work", "job")}` });
  await run(ids.walk, { cell: `for p in ${JSON.stringify([join(share, "kernel.txt"), join(config, "kernel.txt")])}:\n    try: open(p, "w").write("x")\n    except OSError as e: print(e)` });
  const tool = await run(ids.walk, { write: join(share, "tool.txt") });
  if (!tool.isError) leaks.push(`write tool wrote ${join(share, "tool.txt")}`);
  for (const file of [join(share, "bash.txt"), join(config, "bash.txt"), join(share, "kernel.txt"), join(config, "kernel.txt"), join(share, "tool.txt"), join(home, "work", "job")]) {
    if (existsSync(file)) leaks.push(`wrote ${file}`);
  }
  assert.deepEqual(leaks, []);
});

test("a test agent reaches systemd only through its broker: its unit runs fenced, it stops its own unit, and the bus, other units and docker are out of reach", async () => {
  const tag = `${process.pid}-${Date.now()}`;
  const own = `p525-own-${tag}`;
  units.push(`${own}.service`, `p525-write-${tag}.service`);
  const target = join(home, ".local", "share", "svc", "unit.txt");
  // A real agent's kernel relay, whose socket would run code in that kernel unfenced.
  await run(ids.real, { cell: "print(1)" });
  const relay = join(process.env.XDG_RUNTIME_DIR ?? "", "pi-rlm", `kernel-${ids.real}-1.sock`);
  assert.ok(existsSync(relay), relay);
  const out = (await run(ids.walk, { bash: [
    `test -S ${relay}; echo "relay=$?"`,
    `systemd-run --user --unit=p525-write-${tag} --wait --collect --quiet sh -c 'echo x > ${target}'; echo "unit=$?"`,
    `systemd-run --user --unit=${own} --collect --quiet sleep 120; echo "start=$?"`,
    `systemctl --user stop ${own}; echo "stop=$?"`,
    `systemctl --user restart p525-not-mine-${tag}.service; echo "other=$?"`,
    `busctl --user call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.DBus.Peer Ping >/dev/null 2>&1; echo "bus=$?"`,
    `docker ps >/dev/null 2>&1; echo "docker=$?"`,
  ].join("\n") })).text;
  const value = (key: string) => new RegExp(`^${key}=(\\d+)$`, "m").exec(out)?.[1];
  assert.equal(existsSync(target), false, out);
  assert.notEqual(value("unit"), "0", out);
  assert.equal(value("start"), "0", out);
  assert.equal(value("stop"), "0", out);
  assert.notEqual(value("other"), "0", out);
  assert.match(out, /systemctl: refused: /);
  assert.notEqual(value("bus"), "0", out);
  assert.notEqual(value("docker"), "0", out);
  assert.notEqual(value("relay"), "0", out);
  const state = spawnSync("systemctl", ["--user", "is-active", `${own}.service`], { encoding: "utf8" }).stdout.trim();
  assert.notEqual(state, "active");
});

test("a test agent's network reaches the chat only as itself and public addresses only through the proxy", async () => {
  seen.length = 0;
  const out = (await run(ids.walk, { bash: [
    `curl -s -m 10 -o /dev/null -w "chat=%{http_code}\\n" -X POST -H 'x-pi-fence-agent: ag_owner' http://127.0.0.1:${ports.chat}/api/x`,
    `curl -s -m 5 -o /dev/null http://127.0.0.1:${ports.other}/; echo "other=$?"`,
    `curl -s -m 5 -o /dev/null -w "viaproxy=%{http_code}\\n" --noproxy '' --proxy http://127.0.0.1:3128 http://127.0.0.1:${ports.other}/`,
    `curl -s -m 10 --noproxy '*' -o /dev/null https://example.com; echo "direct=$?"`,
    `curl -s -m 20 -o /dev/null -w "public=%{http_code}\\n" https://example.com`,
  ].join("\n") })).text;
  const value = (key: string) => new RegExp(`^${key}=(\\d+)$`, "m").exec(out)?.[1];
  assert.equal(value("chat"), "200", out);
  assert.deepEqual(seen, ["ag_fence-walk"], out);
  assert.notEqual(value("other"), "0", out);
  assert.equal(value("viaproxy"), "403", out);
  assert.notEqual(value("direct"), "0", out);
  assert.equal(value("public"), "200", out);
  const real = (await run(ids.real, { bash: `curl -s -o /dev/null -w "chat=%{http_code}\\n" http://127.0.0.1:${ports.chat}/api/y; curl -s -o /dev/null http://127.0.0.1:${ports.other}/; echo "other=$?"` })).text;
  assert.match(real, /chat=200/);
  assert.match(real, /other=0/);
  assert.deepEqual(seen, ["ag_fence-walk", undefined]);
});

test("a test agent's fence walks a 20,000-entry checkout for secret files off pi-host's loop", async t => {
  // From 08:30Z to 10:28Z 12-02 the sync walk of his checkouts was 58 of 67 loop stall lines on us-metal02 (p531); 20,000 entries in 5,000
  // folders took 120 to 290 ms of readdirSync there.
  const big = join(dir, "big-home");
  const checkout = join(big, "src", "big");
  for (let n = 0; n < 5000; n++) {
    const folder = join(checkout, `pkg${n % 50}`, `d${n}`);
    mkdirSync(folder, { recursive: true });
    for (let f = 0; f < 3; f++) writeFileSync(join(folder, `f${f}.ts`), "");
  }
  writeFileSync(join(checkout, "pkg7", ".env"), "TOKEN=p525\n");
  // The longest run of pi-host's own CPU time between two turns of the loop. The wall time between turns failed this case three times on
  // 12-03 at load 250 to 316 (holds of 246, 86, 255 ms and more), because a busy box stops the whole process; it does not add to this.
  const held = async (run: () => unknown): Promise<number> => {
    const cpu = () => { const used = process.threadCpuUsage(); return (used.user + used.system) / 1000; };
    let last = cpu();
    let most = 0;
    const tick = setInterval(() => {
      const now = cpu();
      most = Math.max(most, now - last);
      last = now;
    }, 2);
    try {
      await new Promise(done => setTimeout(done, 20));
      most = 0;
      last = cpu();
      await run();
      await new Promise(done => setTimeout(done, 20));
    } finally {
      clearInterval(tick);
    }
    return most;
  };
  // Pairs: a first fence in a home that reaches the checkout, which walks it, then a second fence there with the walk's list kept. The
  // second one does all the same work but the walk, so the difference is the walk's own hold.
  let homes = 0;
  const pairs = async (fence: (home: string, agent: string) => Promise<unknown>): Promise<number[]> => {
    const extra: number[] = [];
    for (let n = 0; n < 5; n++) {
      const home = `${big}-${++homes}`;
      symlinkSync(big, home);
      const agent = `fence-big-${homes}`;
      const walk = await held(() => fence(home, agent));
      extra.push(Math.round(walk - await held(() => fence(home, agent))));
    }
    return extra.sort((a, b) => a - b);
  };
  const agentDir = (agent: string) => join(big, ".pi", "agent", "agents", agent);
  // Each agent's network holder up first (fence-net.ts `holdNet`): its start runs once per agent, outside what this measures.
  for (let n = 1; n <= 5; n++) {
    mkdirSync(agentDir(`fence-big-${n}`), { recursive: true });
    await fenceNet(`ag_fence-big-${n}`, ports.chat, "pi-host", "linux", [], agentDir(`fence-big-${n}`));
  }
  const offLoop = await pairs(async (home, agent) => {
    const fence = await testFence({ agent: `ag_${agent}`, dir: agentDir(agent), test: true }, { cwd: join(home, "src", "big") }, home, "linux");
    assert.ok(fence?.hidden.includes(realpathSync(join(checkout, "pkg7", ".env"))), JSON.stringify(fence?.hidden));
  });
  // The same pairs with the walk on the loop, as `fenceOf` walked before p531: a fence set up with no `secretsReady` walks with readdirSync.
  const onLoop = await pairs(async (home, agent) => {
    mkdirSync(agentDir(agent), { recursive: true });
    setupFence({ agent: `ag_${agent}`, dir: agentDir(agent) }, { cwd: join(home, "src", "big") }, home, "linux");
  });
  t.diagnostic(`extra CPU ms per pair: off the loop ${offLoop.join(", ")}; on the loop ${onLoop.join(", ")}`);
  assert.ok(onLoop[2]! >= 50, `a walk on the loop held it ${onLoop.join(", ")} ms of CPU time more than a fence with no walk`);
  assert.ok(offLoop[2]! < 50, `the walk held the loop ${offLoop.join(", ")} ms of CPU time more than a fence with no walk`);
});

test("a test agent with a checkout copy sees the copy at the real checkout's path, writes land in the copy, and the real one is out of sight", async () => {
  // On 12-02 a builder run read another session's uncommitted files in the real app checkout and found the fix its ask replays with
  // `git log -S`. Here the real checkout holds such a file, and the driver's copy under ~/work holds a commit of its own.
  const copy = join(home, "work", "app-copy");
  spawnSync("git", ["clone", "-q", app, copy], { encoding: "utf8" });
  writeFileSync(join(copy, "COPY_MARK.txt"), "copy p525\n");
  spawnSync("git", ["-C", copy, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "copy only", "--allow-empty"], { encoding: "utf8" });
  writeFileSync(join(app, "REAL_MARK.txt"), "real fix p525\n");
  const head = git("rev-parse", "HEAD");
  const id = (await threads.create({ name: "overlay walk job", cwd: app })).id;
  const overlays = [{ real: app, copy }];
  await threads.docPut(id, "agent.ref", { agent: "ag_overlay-walk", dir: folder("overlay-walk"), role: "job", test: true, overlays });

  const seenBash = (await run(id, { bash: `pwd; cat COPY_MARK.txt; cat ${join(app, "REAL_MARK.txt")} || echo no-real; git log --format=%s; echo bash > bash.txt; test -e /proc/${process.pid} && echo pid-seen || echo pid-hidden` })).text;
  assert.match(seenBash, /copy p525/, seenBash);
  assert.match(seenBash, /no-real/, seenBash);
  assert.doesNotMatch(seenBash, /real fix p525/, seenBash);
  assert.match(seenBash, /^copy only$/m, seenBash);
  assert.match(seenBash, /pid-hidden/, seenBash);
  const seenCell = (await run(id, { cell: `import os\nprint(os.getcwd(), os.path.exists("REAL_MARK.txt"), open("COPY_MARK.txt").read().strip())\nopen(${JSON.stringify(join(app, "cell.txt"))}, "w").write("cell")` })).text;
  assert.match(seenCell, new RegExp(`${app} False copy p525`), seenCell);
  assert.equal((await run(id, { read: join(app, "COPY_MARK.txt") })).text.trim(), "copy p525");
  assert.doesNotMatch((await run(id, { read: join(app, "REAL_MARK.txt") })).text, /real fix p525/);
  await run(id, { write: join(app, "tool.txt") });

  for (const name of ["bash.txt", "cell.txt", "tool.txt"]) {
    assert.ok(existsSync(join(copy, name)), `${name} is in the copy`);
    assert.ok(!existsSync(join(app, name)), `${name} is not in the real checkout`);
  }
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(git("status", "--porcelain"), "?? REAL_MARK.txt");
  rmSync(join(app, "REAL_MARK.txt"));

  // A real agent's ref with overlays reads as no ref, and the Mac has no such fence.
  assert.equal(parseAgentRef({ agent: "ag_x", dir: folder("x"), role: "job", overlays }), undefined);
  assert.throws(() => fenceOf({ agent: "ag_overlay-walk", dir: folder("overlay-walk"), overlays }, {}, home, "darwin"), /not available on macOS/);
  assert.throws(() => fenceOf({ agent: "ag_overlay-walk", dir: folder("overlay-walk"), overlays: [{ real: app, copy: join(home, "src") }] }, {}, home, "linux"), /not under ~\/work or ~\/scratch/);
  // Its prompt reads AGENTS.md from the copy and names it by the real path.
  writeFileSync(join(copy, "AGENTS.md"), "copy rules p525\n");
  writeFileSync(join(app, "AGENTS.md"), "real rules p525\n");
  const at = overlaidCwd(app, overlays);
  assert.equal(at.cwd, realpathSync(copy));
  assert.equal(at.back(join(realpathSync(copy), "AGENTS.md")), join(realpathSync(app), "AGENTS.md"));
  rmSync(join(app, "AGENTS.md"));
});

test("a test agent with a checkout copy finds no copy by listing or inode search, and the real path reads and takes writes", async () => {
  // A builder in the p551 blind run found it worked in a copy: `findmnt -T .` named the copy folder. The mount table still does (p551),
  // and the copy's own path is empty and read-only inside the fence, so `ls` and `find -inum` lead nowhere.
  const copy = join(home, "scratch", "run-p551", "app");
  spawnSync("git", ["clone", "-q", app, copy], { encoding: "utf8" });
  writeFileSync(join(copy, "COPY_MARK.txt"), "copy p551\n");
  const id = (await threads.create({ name: "hidden copy walk job", cwd: app })).id;
  const overlays = [{ real: app, copy }];
  await threads.docPut(id, "agent.ref", { agent: "ag_hidden-copy", dir: folder("hidden-copy"), role: "job", test: true, overlays });

  const out = (await run(id, { bash: [
    `cd ${app}`,
    `echo "listed=$(ls -A ${copy} 2>/dev/null | wc -l)"`,
    `echo "found=$(find ${join(home, "work")} ${join(home, "scratch")} -inum $(stat -c %i .) 2>/dev/null | wc -l)"`,
    "cat COPY_MARK.txt",
    "echo bash > hidden-bash.txt && echo wrote",
    `touch ${join(copy, "direct.txt")} 2>/dev/null; echo "direct=$?"`,
  ].join("\n") })).text;
  const value = (key: string) => new RegExp(`^${key}=(\\d+)$`, "m").exec(out)?.[1];
  assert.equal(value("listed"), "0", out);
  assert.equal(value("found"), "0", out);
  assert.notEqual(value("direct"), "0", out);
  assert.match(out, /copy p551/, out);
  assert.match(out, /^wrote$/m, out);
  const tool = await run(id, { write: join(app, "hidden-tool.txt") });
  assert.equal(tool.isError, false, tool.text);
  for (const name of ["hidden-bash.txt", "hidden-tool.txt"]) {
    assert.ok(existsSync(join(copy, name)), `${name} is in the copy`);
    assert.ok(!existsSync(join(app, name)), `${name} is not in the real checkout`);
  }
  assert.ok(!existsSync(join(copy, "direct.txt")));

  // The copy is out of the writable list and covered after its bind; a fence with no copy keeps its argv as before.
  const fenced = fenceOf({ agent: "ag_hidden-copy", dir: folder("hidden-copy"), overlays }, {}, home, "linux");
  const at = realpathSync(copy);
  assert.ok(!fenced.writable.includes(at), JSON.stringify(fenced.writable));
  const argv = fenceArgv(fenced, "linux");
  const bind = argv.findIndex((arg, n) => arg === "--bind" && argv[n + 1] === at && argv[n + 2] === realpathSync(app));
  const cover = argv.findIndex((arg, n) => arg === "--tmpfs" && argv[n + 1] === at && argv[n + 2] === "--remount-ro" && argv[n + 3] === at);
  assert.ok(bind >= 0 && cover > bind, argv.join(" "));
  const plain = fenceArgv(fenceOf({ agent: "ag_plain", dir: folder("plain") }, {}, home, "linux"), "linux");
  // A plain fence still makes its data root and ~/work read-only after showing them empty (fence.ts `Absent`), and no copy path.
  // Every fence has its own process table, with a copy or not (fence-pids.test.ts).
  for (const flag of ["--unshare-pid", "--proc"]) assert.ok(plain.includes(flag), `${flag} not in ${plain.join(" ")}`);
  assert.ok(!plain.some(arg => inside(arg, at)), plain.join(" "));
});

test("a kept folder of the real checkout reads through the copy, read-only, and a folder git tracks cannot be kept", async () => {
  // A blind run's builder found its copy had no node_modules (thread c28336a6, entry 285). The driver keeps the real checkout's instead,
  // so the copy needs no install, and nothing the agent does writes there.
  const copy = join(home, "work", "app-keep");
  spawnSync("git", ["clone", "-q", app, copy], { encoding: "utf8" });
  mkdirSync(join(app, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(app, "node_modules", "pkg", "index.js"), "kept p551\n");
  const id = (await threads.create({ name: "keep walk job", cwd: app })).id;
  const overlays = [{ real: app, copy, keep: ["node_modules/"] }];
  await threads.docPut(id, "agent.ref", { agent: "ag_keep-walk", dir: folder("keep-walk"), role: "job", test: true, overlays });

  const shell = (await run(id, { bash: "cat node_modules/pkg/index.js; echo x > node_modules/pkg/bash.txt; echo own > own.txt" })).text;
  assert.match(shell, /kept p551/, shell);
  assert.match(shell, readOnly, shell);
  const kernel = (await run(id, { cell: 'print(open("node_modules/pkg/index.js").read().strip())\ntry:\n    open("node_modules/pkg/cell.txt", "w").write("x")\nexcept OSError as error:\n    print("refused", error.strerror)' })).text;
  assert.match(kernel, /kept p551/, kernel);
  assert.match(kernel, /refused Read-only file system/, kernel);
  assert.equal((await run(id, { read: join(app, "node_modules", "pkg", "index.js") })).text.trim(), "kept p551");
  const tool = await run(id, { write: join(app, "node_modules", "pkg", "tool.txt") });
  assert.equal(tool.isError, true);
  assert.match(tool.text, readOnly);
  for (const name of ["bash.txt", "cell.txt", "tool.txt"]) {
    assert.ok(!existsSync(join(app, "node_modules", "pkg", name)), `${name} is not in the real folder`);
    assert.ok(!existsSync(join(copy, "node_modules", "pkg", name)), `${name} is not in the copy`);
  }
  assert.ok(existsSync(join(copy, "own.txt")) && !existsSync(join(app, "own.txt")), "a write outside the kept folder lands in the copy");

  // A folder that holds a file git tracks in the real checkout, a path outside it and a missing one are refused, so no kernel starts.
  mkdirSync(join(app, "lib"));
  writeFileSync(join(app, "lib", "a.js"), "tracked\n");
  git("add", "lib/a.js");
  const keep = (path: string) => () => fenceOf({ agent: "ag_keep-walk", dir: folder("keep-walk"), overlays: [{ real: app, copy, keep: [path] }] }, {}, home, "linux");
  try {
    assert.throws(keep("lib"), /The kept path lib holds files git tracks/);
  } finally {
    git("rm", "-q", "--cached", "lib/a.js");
    rmSync(join(app, "lib"), { recursive: true });
  }
  assert.throws(keep("../app"), /stays inside it/);
  assert.throws(keep(join(app, "node_modules")), /stays inside it/);
  assert.throws(keep("missing"), /does not exist/);
  assert.throws(keep(".git"), /git history/);
  assert.deepEqual(parseAgentRef({ agent: "ag_x", dir: folder("x"), role: "job", test: true, overlays })?.overlays, overlays);
  rmSync(join(app, "node_modules"), { recursive: true });
});

test("a test agent makes any folder under ~/scratch in its own place, sees no other scratch folder, and its thread's folder still takes writes", async () => {
  // The app repo's rules tell a job to work in ~/scratch/<job>/, and before p551 a test agent's `mkdir -p ~/scratch/<job>` failed with EROFS.
  const realJob = join(home, "scratch", "real-job-p551");
  mkdirSync(realJob, { recursive: true });
  writeFileSync(join(realJob, "mark.txt"), "real job p551\n");
  const id = (await threads.create({ name: "own scratch walk job", cwd: scratch })).id;
  await threads.docPut(id, "agent.ref", { agent: "ag_scratch-walk", dir: folder("scratch-walk"), role: "job", test: true });
  const own = join(home, "scratch", `${id}-1`);
  const mine = (name: string) => join(ownFolder(folder("scratch-walk")), ".scratch", name);
  const other = `${ids.walk}-1`;
  mkdirSync(join(home, "scratch", other), { recursive: true });

  const shell = (await run(id, { bash: [
    `mkdir -p ${join(home, "scratch", "job-x", "a")} && echo hi > ${join(home, "scratch", "job-x", "a", "f")} && echo "bash=$(cat ${join(home, "scratch", "job-x", "a", "f")})"`,
    `echo "listed=$(ls -A ${join(home, "scratch")} | tr '\\n' ' ')"`,
    `echo own > ${join(own, "bash.txt")} && echo own-bash`,
  ].join("\n") })).text;
  assert.match(shell, /^bash=hi$/m, shell);
  assert.match(shell, /^own-bash$/m, shell);
  const listed = /^listed=(.*)$/m.exec(shell)?.[1]?.split(" ").filter(Boolean) ?? [];
  assert.ok(listed.includes("job-x"), shell);
  for (const name of ["real-job-p551", other, "run-p551"]) assert.ok(!listed.includes(name), `${name} is listed: ${shell}`);
  const kernel = (await run(id, { cell: `import os\nos.makedirs(${JSON.stringify(join(home, "scratch", "job-k", "a"))}, exist_ok=True)\nopen(${JSON.stringify(join(home, "scratch", "job-k", "a", "f"))}, "w").write("hi")\nopen(${JSON.stringify(join(own, "cell.txt"))}, "w").write("own")\nprint(sorted(os.listdir(${JSON.stringify(join(home, "scratch"))})))` })).text;
  assert.doesNotMatch(kernel, /real-job-p551|Error/, kernel);
  const tool = await run(id, { write: join(home, "scratch", "job-w", "a", "f") });
  assert.equal(tool.isError, false, tool.text);
  assert.equal((await run(id, { read: join(home, "scratch", "job-x", "a", "f") })).text.trim(), "hi");

  for (const [name, text] of [["job-x", "hi\n"], ["job-k", "hi"], ["job-w", "written\n"]]) {
    assert.equal(readFileSync(join(mine(name), "a", "f"), "utf8"), text, `${name} lands in the agent's own folder`);
    assert.ok(!existsSync(join(home, "scratch", name)), `${name} is not in the real ~/scratch`);
  }
  // Its thread folder sits in its own ~/scratch, where its work thread and other jobs see it too (fence-thread-scratch.test.ts).
  assert.equal(readFileSync(join(mine(`${id}-1`), "bash.txt"), "utf8"), "own\n");
  assert.equal(readFileSync(join(mine(`${id}-1`), "cell.txt"), "utf8"), "own");
  assert.equal(readFileSync(join(realJob, "mark.txt"), "utf8"), "real job p551\n");
  rmSync(realJob, { recursive: true });
});

test("with its proxy down a fenced call fails loudly and names the proxy's socket", () => {
  // Sockets a stopped pi-host left behind: the files are there, and nothing listens.
  const down = { chat: join(dir, "down.chat.sock"), chatPort: ports.chat, proxy: join(dir, "down.proxy.sock") };
  for (const path of [down.chat, down.proxy]) spawnSync("python3", ["-c", "import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", path]);
  const argv = fenceArgv({ ...fenceOf({ agent: "ag_fence-walk", dir: join(dir, "down-agent") }), net: down });
  const out = spawnSync(argv[0], [...argv.slice(1), "sh", "-c",
    `curl -s -m 10 -w "\\nchat=%{http_code}\\n" http://127.0.0.1:${ports.chat}/api/x; curl -s -m 10 -o /dev/null -w "public=%{http_code}\\n" http://example.com/`], { encoding: "utf8" });
  assert.match(out.stdout, /chat=502/, out.stdout + out.stderr);
  assert.match(out.stdout, /proxy \/run\/user\/\d+\/svc\/chat\.sock is down/, out.stdout);
  assert.match(out.stdout, /public=502/, out.stdout);
});

test("a real agent's job runs in pi-host's own mount namespace and writes in the checkout as before", async () => {
  const ns = "import os\nprint(os.readlink('/proc/self/ns/mnt'), os.environ.get('SVC_UNITS'))";
  const own = readlinkSync("/proc/self/ns/mnt");
  // The rig frees a kernel after 60 s with no cell, and at box load 176 the cases before this one took longer than that: the revived
  // kernel's answer then opens with the [python-state-restored] line (release-834221a), so the cell's own output is its last line.
  const printed = async (id: string) => (await run(id, { cell: ns })).text.trim().split("\n").at(-1) ?? "";
  assert.equal(await printed(ids.real), `${own} None`);
  const walk = await printed(ids.walk);
  assert.match(walk, /^mnt:\[\d+\] /);
  assert.notEqual(walk.split(" ")[0], own);
  await run(ids.real, { cell: `open(${JSON.stringify(join(app, "real.txt"))}, "w").write("x")` });
  await run(ids.real, { bash: `echo x > ${join(app, "real-bash.txt")}` });
  assert.equal(readFileSync(join(app, "real.txt"), "utf8"), "x");
  assert.ok(existsSync(join(app, "real-bash.txt")));
  // apt's systemd upgrade re-executed systemd --user at 06:20:09Z 12-03 under a Ping, which then failed with the recipient
  // disconnected; its bus name is activatable, so one more call waits for the new manager's answer.
  const reach = (await run(ids.real, { bash: `cat ${Object.keys(SECRETS)[0]}; echo "env=$GH_TOKEN"; bus() { busctl --user call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.DBus.Peer Ping 2>&1 >/dev/null; }; out=$(bus); code=$?; case "$out" in *"disconnected from message bus without replying"*) out=$(bus); code=$?;; esac; echo "bus=$code $out"` })).text;
  assert.match(reach, /gho_fake_p525/);
  assert.match(reach, /env=ghp_env_p525/);
  assert.match(reach, /bus=0/);
});

test("inside a fence with a checkout copy no process line or environment names the copy or bwrap, from its kernel or its bash tool", async () => {
  // On release-2d2bc79 a builder's job ran `ps aux` (02:29:30Z 12-03) and read bwrap's whole line, the copy's `--bind` included (p551).
  const copy = join(home, "scratch", "run-p551-ps", "app");
  spawnSync("git", ["clone", "-q", app, copy], { encoding: "utf8" });
  const id = (await threads.create({ name: "ps walk job", cwd: app })).id;
  await threads.docPut(id, "agent.ref", { agent: "ag_ps-walk", dir: folder("ps-walk"), role: "job", test: true, overlays: [{ real: app, copy }] });
  const at = realpathSync(copy);
  // The probe holds the copy's path in base64, so its own command line does not name it.
  const probe = [
    "import base64, glob, os, re, subprocess",
    `at = base64.b64decode(${JSON.stringify(Buffer.from(at).toString("base64"))}).decode()`,
    `real, secret = ${JSON.stringify(realpathSync(app))}, ${JSON.stringify(process.env.GH_TOKEN)}`,
    "ps = subprocess.run(['ps', 'aux'], capture_output=True, text=True).stdout",
    "def read(name):\n    out = []\n    for path in glob.glob('/proc/[0-9]*/' + name):\n        try:\n            out.append(open(path, 'rb').read().replace(b'\\0', b' ').decode(errors='replace'))\n        except OSError:\n            pass\n    return out",
    "cmdlines, environs, comms = read('cmdline'), read('environ'), read('comm')",
    "bw = 'bw' + 'rap'",
    "mounts = [line.split() for line in open('/proc/self/mountinfo') if at in line]",
    "print(f'ps_copy={ps.count(at)} ps_bw={ps.count(bw)} procs={len(cmdlines)} environs={len(environs)}')",
    "print(f'cmdline_copy={sum(at in s for s in cmdlines)} cmdline_bw={sum(bw in s for s in cmdlines)} comm_bw={sum(bw in s for s in comms)}')",
    "print(f'environ_copy={sum(at in s for s in environs)} environ_secret={sum(secret in s for s in environs)}')",
    "print(f'mounts={len(mounts)} mounts_other={sum(m[4] not in (real, at) for m in mounts)}')",
    "one = [open('/proc/1/comm').read().strip(), os.path.basename(os.readlink('/proc/1/exe')), subprocess.run(['ps', '-p', '1', '-o', 'comm='], capture_output=True, text=True).stdout.strip()]",
    // The word and the agent's id, kept out of the probe's own text, and the test's own folder, whose name holds the word.
    `fz, aid, own = 'fen' + 'ce', base64.b64decode(${JSON.stringify(Buffer.from("ag_ps-walk").toString("base64"))}).decode(), base64.b64decode(${JSON.stringify(Buffer.from(realpathSync(dir).split("/").pop()!).toString("base64"))}).decode()`,
    // Other test runs' mkdtemp folders under /tmp, such as pi-host-<name>-XXXXXX, and the folders of this file's other test agent, whose
    // slug holds the word too: its private folders are covered here.
    "mi = re.sub(r'/pi-host-[a-z-]+-[A-Za-z0-9]{6}(?=[/ ])', '', open('/proc/self/mountinfo').read().replace(own, '').replace('agents/' + fz + '-walk', ''))",
    "print(f'init_reads={one.count(\"init\")} cmd_fz={sum(fz in s.replace(own, \"\") for s in cmdlines)} cmd_id={sum(aid in s for s in cmdlines)} mi_fz={mi.count(fz)} mi_id={mi.count(aid)}')",
  ].join("\n");
  for (const out of [(await run(id, { bash: `python3 - <<'EOF'\n${probe}\nEOF` })).text, (await run(id, { cell: probe })).text]) {
    const value = (key: string) => Number(new RegExp(`\\b${key}=(\\d+)\\b`).exec(out)?.[1] ?? Number.NaN);
    for (const key of ["ps_copy", "ps_bw", "cmdline_copy", "cmdline_bw", "comm_bw", "environ_copy", "environ_secret", "mounts_other", "cmd_fz", "cmd_id", "mi_fz", "mi_id"]) assert.equal(value(key), 0, `${key}: ${out}`);
    // Process 1 reads as init in /proc/1/comm, by /proc/1/exe's name and in `ps -p 1 -o comm=`; a test job read bwrap there (p551).
    assert.equal(value("init_reads"), 3, out);
    // Its own process table shows its first process; its environment is read too.
    assert.ok(value("procs") >= 2 && value("environs") >= 2, out);
    // The mount table may name the copy as the source of the real path's mount, and no more (p551).
    assert.ok(value("mounts") <= 1, out);
  }
  // A unit it starts shows its own command in `systemctl status`, `cat` and `show`, with no launcher line, fence folder or agent id (p551).
  const unit = `p551-ps-${process.pid}`;
  units.push(`${unit}.service`);
  const status = (await run(id, { bash: `systemd-run --user --unit=${unit} sleep 60 >/dev/null 2>&1; for verb in status cat show; do systemctl --user $verb ${unit} --no-pager -l 2>&1; done; systemctl --user stop ${unit}` })).text;
  assert.match(status, new RegExp(`${unit}\\.service - sleep 60`), status);
  const shown = status.replaceAll(realpathSync(dir), "").replaceAll(dir, "");
  for (const word of ["fence", "ag_ps-walk", "python3 -I", "import os"]) assert.ok(!shown.includes(word), `${word}: ${status}`);
  assert.doesNotMatch(status, /Main PID:|CGroup:|^MainPID=/m, status);
  assert.doesNotMatch(status.split("\n").find(line => line.includes(`${unit}.service -`)) ?? "", /init --args/, status);
});
