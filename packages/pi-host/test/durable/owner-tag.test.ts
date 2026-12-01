// p661 (10-31): the units vent-lat-cold and dmext-slow-b of two pi threads named no owner on us-metal02, so the d2 orphan reaper could not
// tell them from a finished job's leftovers. A pi kernel tags its processes with LC_PRIME_SESSION, and its systemd-run passes the tag on.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ownerTag, UNIT_TAG_DIR } from "../../src/durable/owner-tag.ts";
import { stablePath } from "../../src/durable/release-path.ts";
import { threadEnv } from "../../src/durable/registry.ts";

const THREAD = "39ca7bbb-37a8-47e5-a06a-d6cea515b3cc";

// p518 (12-02): since 789fc13fd (11-26) the PATH names the shim through pi-host/current, which differs from UNIT_TAG_DIR only inside an
// installed release folder, so the release's own run of this file was red on 87d7270 and green in the checkout.
test("a kernel's env names its thread and short host, and puts the unit-tag shim first on PATH", () => {
  assert.deepEqual(ownerTag(THREAD, "/venv/bin:/usr/bin", ":", "us-metal02.tail0c093d.ts.net"),
    { LC_PRIME_SESSION: `${THREAD}@us-metal02`, PATH: `${stablePath(UNIT_TAG_DIR)}:/venv/bin:/usr/bin` });
});

test("the shim passes LC_PRIME_SESSION to the next systemd-run on PATH, and adds nothing without it", () => {
  const root = mkdtempSync(join(tmpdir(), "unit-tag-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemd-run"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
    const run = (env: Record<string, string>) => spawnSync(join(UNIT_TAG_DIR, "systemd-run"), ["--user", "--unit=t", "sleep", "1"],
      { encoding: "utf8", env: { PATH: `${UNIT_TAG_DIR}:${bin}:/usr/bin:/bin`, ...env } });
    const tagged = run({ LC_PRIME_SESSION: `${THREAD}@us-metal02` });
    assert.equal(tagged.status, 0, tagged.stderr);
    assert.deepEqual(tagged.stdout.trim().split("\n"), ["-E", "LC_PRIME_SESSION", "--user", "--unit=t", "sleep", "1"]);
    assert.deepEqual(run({}).stdout.trim().split("\n"), ["--user", "--unit=t", "sleep", "1"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// p1331 (11-01): sieun-rules' unit-env shim and this unit-tag shim each skipped only itself, so with both on PATH they exec'd each other
// until the argument list overflowed, and a pi-host kernel's relay never started. Each now skips every file with the shim marker line.
test("with sieun-rules' unit-env shim and the unit-tag shim both on PATH, either order runs the real systemd-run once", () => {
  const root = mkdtempSync(join(tmpdir(), "unit-tag-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemd-run"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
    const unitEnv = join(import.meta.dirname, "../../../sieun-rules/src/unit-env");
    for (const first of [[unitEnv, UNIT_TAG_DIR], [UNIT_TAG_DIR, unitEnv]]) {
      const run = spawnSync(join(first[0]!, "systemd-run"), ["--user", "--unit=t", "sleep", "1"],
        { encoding: "utf8", timeout: 10_000, env: { PATH: `${first.join(":")}:${bin}:/usr/bin:/bin`, HOME: root, LC_PRIME_SESSION: `${THREAD}@us-metal02` } });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(run.stdout.trim().split("\n"), ["-E", "LC_PRIME_SESSION", "--user", "--unit=t", "sleep", "1"]);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// p825 (11-20): blind-replies-run4, a unit an agent factory thread started with its `bash` tool, named no owner, because only the thread's
// kernel had the tag. The env every tool call of a thread runs in now carries it.
test("a command a thread's bash tool runs gets the thread's owner tag and the unit-tag systemd-run first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "unit-tag-"));
  try {
    let out = "";
    const env = await threadEnv(THREAD, () => dir)({});
    const result = await env.exec(`printf '%s\\n' "$LC_PRIME_SESSION" "$(command -v systemd-run)" "$PWD"`,
      { env: {}, inheritEnv: true, onOutput: text => { out += text; } }, BACKGROUND_CONTEXT);
    assert.ok(result.ok && result.value.exitCode === 0, out);
    assert.deepEqual(out.trim().split("\n"), [`${THREAD}@${hostname().split(".")[0]}`, join(stablePath(UNIT_TAG_DIR), "systemd-run"), dir]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// p481 (11-30): the fixture server p466dd-fix0.service of a job of thread 72ba1ed2 ran 15 h after its job, because a unit named only its
// thread, which lives for weeks. A job's kernel and its `bash` tool calls now also carry the chain of jobs they run in.
test("a job's env names the jobs it sits in, outermost first, and the root's env names none", async () => {
  assert.equal(ownerTag(THREAD, "/usr/bin", ":", "us-metal02", [40, 418088]).LC_PRIME_JOB, `${THREAD}:40/418088`);
  assert.equal("LC_PRIME_JOB" in ownerTag(THREAD, "/usr/bin", ":", "us-metal02"), false);
  const dir = mkdtempSync(join(tmpdir(), "unit-tag-"));
  // This test may itself run in a job's kernel, whose tag the root's command would inherit.
  const inherited = process.env.LC_PRIME_JOB;
  delete process.env.LC_PRIME_JOB;
  try {
    const asked: number[] = [];
    const envOf = threadEnv(THREAD, () => dir, async conversation => { asked.push(conversation); return conversation === 1 ? [] : [40, conversation]; });
    const tagOf = async (conversationId: number) => {
      let out = "";
      const result = await (await envOf({ conversationId })).exec(`printf '%s\\n' "\${LC_PRIME_JOB-none}"`, { env: {}, inheritEnv: true, onOutput: text => { out += text; } }, BACKGROUND_CONTEXT);
      assert.ok(result.ok && result.value.exitCode === 0, out);
      return out.trim();
    };
    assert.equal(await tagOf(418088), `${THREAD}:40/418088`);
    assert.equal(await tagOf(1), "none");
    assert.deepEqual(asked, [418088, 1]);
  } finally {
    if (inherited !== undefined) process.env.LC_PRIME_JOB = inherited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("both systemd-run shims pass the job tag and the outlives mark to the unit", () => {
  const root = mkdtempSync(join(tmpdir(), "unit-tag-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemd-run"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
    const unitEnv = join(import.meta.dirname, "../../../sieun-rules/src/unit-env");
    for (const shim of [UNIT_TAG_DIR, unitEnv]) {
      const run = (env: Record<string, string>) => spawnSync(join(shim, "systemd-run"), ["--user", "--unit=t", "sleep", "1"],
        { encoding: "utf8", timeout: 10_000, env: { PATH: `${shim}:${bin}:/usr/bin:/bin`, HOME: root, LC_PRIME_SESSION: `${THREAD}@us-metal02`, LC_PRIME_JOB: `${THREAD}:40/418088`, ...env } });
      assert.deepEqual(run({}).stdout.trim().split("\n"), ["-E", "LC_PRIME_SESSION", "-E", "LC_PRIME_JOB", "--user", "--unit=t", "sleep", "1"], shim);
      assert.deepEqual(run({ UNIT_OUTLIVES_JOB: "the parent walks this server" }).stdout.trim().split("\n"),
        ["-E", "LC_PRIME_SESSION", "-E", "LC_PRIME_JOB", "-E", "UNIT_OUTLIVES_JOB", "--user", "--unit=t", "sleep", "1"], shim);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// p481 (11-30): the rig container p224-rig, started with `docker run` from a duty job's bash tool, carried no label, because only a kernel
// has sieun-rules' docker shim on PATH. pi-host's own shim now labels a container with its thread, its job and the outlives mark.
test("both docker shims label a run and a create with the thread, the job and the outlives mark, and pass any other command as it is", () => {
  const root = mkdtempSync(join(tmpdir(), "unit-tag-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "docker"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
    const unitEnv = join(import.meta.dirname, "../../../sieun-rules/src/unit-env");
    const tags = { LC_PRIME_SESSION: `${THREAD}@us-metal02`, LC_PRIME_JOB: `${THREAD}:40/418088` };
    for (const shim of [UNIT_TAG_DIR, unitEnv]) {
      const run = (args: string[], env: Record<string, string>) => spawnSync(join(shim, "docker"), args,
        { encoding: "utf8", timeout: 10_000, env: { PATH: `${shim}:${bin}:/usr/bin:/bin`, HOME: root, ...env } }).stdout.trim().split("\n");
      assert.deepEqual(run(["run", "-d", "--name", "rig", "img", "sleep", "infinity"], tags),
        ["run", "--label", `ai.virev.owner=${THREAD}@us-metal02`, "--label", `ai.virev.job=${THREAD}:40/418088`, "-d", "--name", "rig", "img", "sleep", "infinity"], shim);
      assert.deepEqual(run(["--context", "x", "container", "create", "img"], { ...tags, UNIT_OUTLIVES_JOB: "the parent walks it" }),
        ["--context", "x", "container", "create", "--label", `ai.virev.owner=${THREAD}@us-metal02`, "--label", `ai.virev.job=${THREAD}:40/418088`, "--label", "ai.virev.outlives-job=the parent walks it", "img"], shim);
      assert.deepEqual(run(["run", "img"], { LC_PRIME_SESSION: tags.LC_PRIME_SESSION }), ["run", "--label", `ai.virev.owner=${THREAD}@us-metal02`, "img"], shim);
      assert.deepEqual(run(["exec", "rig", "ps"], tags), ["exec", "rig", "ps"], shim);
      assert.deepEqual(run(["run", "img"], {}), ["run", "img"], shim);
    }
    const both = spawnSync(join(unitEnv, "docker"), ["run", "img"], { encoding: "utf8", timeout: 10_000, env: { PATH: `${unitEnv}:${UNIT_TAG_DIR}:${bin}:/usr/bin:/bin`, HOME: root, ...tags } });
    assert.deepEqual(both.stdout.trim().split("\n"), ["run", "--label", `ai.virev.owner=${THREAD}@us-metal02`, "--label", `ai.virev.job=${THREAD}:40/418088`, "img"], "with both shims on PATH the labels are added once");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
