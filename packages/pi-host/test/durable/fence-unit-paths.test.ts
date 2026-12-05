/**
 * A test agent's unit names a path only in its own view (fence-units.ts `STARTER`, p590). Before, systemd opened StandardOutput=file:,
 * StandardError=, StandardInput=file: and EnvironmentFile= paths in its own mount namespace, outside the fence, and the unit's fence took the
 * caller's cwd as its scope, so a --working-directory under ~/scratch bound that real folder writable. On 12-05 a probe wrote a file
 * outside the fence and read another into the command's environment.
 * 1. A path the agent cannot write in its view, such as his ~/work, takes no write, and his gh login file reads into no variable.
 * 2. A path in its own ~/scratch, its /tmp or its checkout copy takes the write where the agent sees it, in its own folder or the copy.
 * 3. A --working-directory in another job's real ~/scratch folder fails as a missing folder does, and the real folder takes no write.
 * 4. A property that names a command or a path systemd opens itself, such as LoadCredential or ExecStartPre, is answered as unknown.
 * 5. The command still runs inside the fence, and a save check's runner unit starts in a copy, in its old and new forms.
 * The home is a temporary folder, so ~/Documents/Github/app here stands for a real checkout such as auto-sns-agent.
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { ownFolder } from "../../src/durable/own-ledger.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-unit-paths-"));
const home = join(dir, "home");
process.env.HOME = home;
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const app = join(home, "Documents", "Github", "app");
const copy = join(home, "work", "app-copy");
const walkHome = join(home, "scratch", "walk-home");
const otherJob = join(home, "scratch", "other-job-p590");
const outside = join(home, "work", "outside-p590");
const folder = (slug: string) => join(home, ".pi", "agent", "agents", slug);
const tag = `${process.pid}-${Date.now()}`;
const realTmp = join("/tmp", `p590-unit-${tag}.txt`);

let rlm: DurableRlm;
let threads: DurableThreads;
const ids = { walk: "", copy: "" };

function respond({ messages }: { messages: readonly Message[] }) {
  if (messages.at(-1)?.role === "toolResult") return say("done");
  const text = lastText(messages);
  return call("bash", { command: text.slice(text.indexOf("DO ") + 3) });
}

/** Runs one bash command on a thread inside its fence and returns the tool result's text. */
async function bash(id: string, command: string): Promise<string> {
  const seen = results((await threads.entries(id, { after: 0, limit: 1000 })).entries).length;
  await threads.submit(id, { text: `DO ${command}` });
  return (await until(`a tool result on ${id}`, async () => results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen], 120_000)).text;
}

/** One `systemd-run --wait` line with its exit status printed as `<key>=<status>`. */
const unit = (key: string, words: string): string => `systemd-run --user --unit=p590-${key}-${tag} --wait --collect --quiet ${words} >/dev/null 2>&1; echo "${key}=$?"`;
const value = (out: string, key: string) => new RegExp(`^${key}=(\\d+)$`, "m").exec(out)?.[1];

before(async () => {
  for (const path of [app, walkHome, otherJob, outside, folder("unit-paths"), folder("unit-copy")]) mkdirSync(path, { recursive: true });
  writeFileSync(join(app, "README.md"), "app\n");
  for (const args of [["init", "-q"], ["add", "README.md"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"]]) spawnSync("git", ["-C", app, ...args]);
  spawnSync("git", ["clone", "-q", app, copy]);
  // A credential file of his, which the fence covers with an empty file.
  mkdirSync(join(home, ".config", "gh"), { recursive: true });
  writeFileSync(join(home, ".config", "gh", "hosts.yml"), "P590_SECRET=leaked-p590\n");
  writeFileSync(join(outside, "kept.txt"), "kept p590\n");
  rlm = await DurableRlm.load(rlmOptions(dir));
  threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: walkHome, rlm,
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 200 }, () => respond));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
  });
  ids.walk = (await threads.create({ name: "unit paths job", cwd: walkHome })).id;
  ids.copy = (await threads.create({ name: "unit copy job", cwd: app })).id;
  await threads.docPut(ids.walk, "agent.ref", { agent: "ag_unit-paths", dir: folder("unit-paths"), role: "job", test: true });
  await threads.docPut(ids.copy, "agent.ref", { agent: "ag_unit-copy", dir: folder("unit-copy"), role: "job", test: true, overlays: [{ real: app, copy }] });
});

after(async () => {
  for (const key of ["so-out", "so-own", "env-out", "env-own", "tmp", "wd-other", "wd-own", "cred", "pre", "inner", "save-old", "save-new"]) {
    spawnSync("systemctl", ["--user", "stop", `p590-${key}-${tag}.service`]);
  }
  await threads?.shutdown();
  await rlm?.shutdown();
  rmSync(realTmp, { force: true });
  rmSync(dir, { recursive: true, force: true });
});

test("a unit's output, input, environment file and working folder resolve in the agent's own view, and nothing lands outside", async () => {
  const own = join(home, "scratch", "job-p590");
  const mine = (...path: string[]) => join(ownFolder(folder("unit-paths")), ...path);
  const out = await bash(ids.walk, [
    `mkdir -p ${own} && printf 'P590_OWN=own-p590\\n' > ${own}/own.env && echo in > ${own}/in.txt`,
    unit("so-out", `-p StandardOutput=append:${outside}/kept.txt echo p590-out`),
    unit("so-own", `-p StandardOutput=file:${own}/out.txt -p StandardInput=file:${own}/in.txt sh -c 'cat; echo p590-own; echo p590-err >&2'`),
    unit("env-out", `-p StandardOutput=file:${own}/env-out.txt -p EnvironmentFile=${home}/.config/gh/hosts.yml sh -c 'echo "secret=$P590_SECRET"'`),
    unit("env-own", `-p StandardOutput=truncate:${own}/env-own.txt -p EnvironmentFile=${own}/own.env sh -c 'echo "own=$P590_OWN"'`),
    unit("tmp", `-p StandardOutput=file:${realTmp} echo p590-tmp`),
    unit("wd-other", `--working-directory=${otherJob} sh -c 'echo x > wd.txt'`),
    unit("wd-own", `--working-directory=${own} sh -c 'pwd > wd.txt'`),
    `systemd-run --user --wait --quiet -p LoadCredential=c:${outside}/kept.txt true; echo "cred=$?"`,
    `systemd-run --user --wait --quiet -p ExecStartPre=/bin/true true 2>&1; echo "pre=$?"`,
    unit("inner", `-p StandardOutput=file:${own}/inner.txt sh -c 'echo x > ${app}/inner.txt; echo "rc=$?"'`),
    `cat ${own}/out.txt ${own}/env-out.txt ${own}/env-own.txt ${own}/inner.txt /tmp/${realTmp.split("/").at(-1)} ${own}/wd.txt`,
  ].join("\n"));

  // 1. Nothing outside: his ~/work reads only, the secret file is not in the fence's view, and the real folders took no write.
  assert.notEqual(value(out, "so-out"), "0", out);
  assert.equal(readFileSync(join(outside, "kept.txt"), "utf8"), "kept p590\n");
  // His gh folder is absent in the agent's view, so the unit fails as systemd fails on a missing environment file.
  assert.equal(value(out, "env-out"), "1", out);
  assert.doesNotMatch(out, /leaked-p590/, out);
  assert.ok(!existsSync(realTmp), "the real /tmp took no write");
  // 3. Another job's real ~/scratch folder is no folder in the agent's view, and took no write.
  assert.equal(value(out, "wd-other"), "200", out);
  assert.ok(!existsSync(join(otherJob, "wd.txt")), "another job's folder took no write");
  // 2. Its own ~/scratch and /tmp take the writes, in its own folder, with stderr following stdout and stdin from its own file.
  for (const key of ["so-own", "env-own", "tmp", "wd-own"]) assert.equal(value(out, key), "0", `${key}: ${out}`);
  assert.equal(readFileSync(mine(".scratch", "job-p590", "out.txt"), "utf8"), "in\np590-own\np590-err\n");
  assert.equal(readFileSync(mine(".scratch", "job-p590", "env-own.txt"), "utf8"), "own=own-p590\n");
  assert.equal(readFileSync(mine(".tmp", realTmp.split("/").at(-1)!), "utf8"), "p590-tmp\n");
  assert.equal(readFileSync(mine(".scratch", "job-p590", "wd.txt"), "utf8"), `${own}\n`);
  // 4. Properties that name a command or a path systemd opens itself are answered as unknown, with systemd-run's own line.
  assert.equal(value(out, "cred"), "1", out);
  assert.equal(value(out, "pre"), "1", out);
  assert.match(out, /^Unknown assignment: ExecStartPre=\/bin\/true$/m, out);
  // 5. The command itself still runs inside the fence, where the real checkout reads only.
  assert.notEqual(/^rc=(\d+)$/m.exec(out)?.[1] ?? "0", "0", out);
  assert.ok(!existsSync(join(app, "inner.txt")));
  assert.doesNotMatch(out, /fence|bwrap|sandbox/i, out);
});

test("a save check's runner unit starts in a checkout copy, its error file in the copy, in the old and the new form", async () => {
  const state = join(app, ".cache", "convex-save-check", "s1");
  const out = await bash(ids.copy, [
    `mkdir -p ${state}`,
    // Its form before app repo 2fc8793c0, which failed "at step STDERR" 2,247 times from 12-03 to 12-05.
    unit("save-old", `--same-dir -p StandardOutput=null -p StandardError=append:${state}/runner.err sh -c 'echo old-p590 >&2'`),
    unit("save-new", `--same-dir -p Type=exec -p StandardOutput=null -- /bin/sh -c 'exec "$@" 2>>"$0"' ${state}/runner.err sh -c 'echo new-p590 >&2; pwd >&2'`),
  ].join("\n"));
  assert.equal(value(out, "save-old"), "0", out);
  assert.equal(value(out, "save-new"), "0", out);
  assert.equal(readFileSync(join(copy, ".cache", "convex-save-check", "s1", "runner.err"), "utf8"), `old-p590\nnew-p590\n${app}\n`);
  assert.ok(!existsSync(join(app, ".cache")), "the real checkout took no write");
});
