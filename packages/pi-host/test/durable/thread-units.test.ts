/**
 * The units an archive stops for a thread (`thread-units.ts`): its kernels' scopes and the transient services that carry its owner tag, and
 * no unit of another thread or with a unit file. The list comes from systemd's transient unit files, and the systemd user manager is asked
 * only about the thread's own units: on 11-29 one `systemctl --user show '*'` per archived thread, 37 and 39 at once, kept the manager
 * from starting any unit on us-metal02 for 40 s and 118 s.
 */
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { jobContainersOf, jobUnitsOf, readUnitFiles, stopJobContainers, stopJobUnits, stopThreadContainers, stopThreadUnits, threadContainersOf, unitsOf, type Container, type UnitFile } from "../../src/durable/thread-units.ts";

const THREAD = "3d7e5ee7-0000-4000-8000-000000000001";
const OTHER = "3d7e5ee7-0000-4000-8000-000000000002";
const relay = (thread: string, conversation: number) =>
  `[systemd-run] /venv/bin/python /release/packages/pi-rlm/relay/kernel_relay.py --socket /run/user/1001/pi-rlm/kernel-${thread}-${conversation}.sock -- /venv/bin/python -m rlm.repl`;
// The files as systemd 259 writes them under /run/user/<uid>/systemd/transient for `systemd-run --user --scope` and `systemd-run --user`.
const HEAD = "# This is a transient unit file, created programmatically via the systemd API. Do not edit.\n[Unit]\n";
const scope = (description: string) => `${HEAD}Description=${description}\nCollectMode=inactive-or-failed\n`;
const service = (command: string, environment: string) =>
  `${HEAD}Description=[systemd-run] ${command}\nCollectMode=inactive-or-failed\n\n[Service]\nWorkingDirectory=/home/sieun\nEnvironment=${environment}\nExecStart=\nExecStart=${command}\n`;

const FILES: UnitFile[] = [
  { id: "app-com.google.Chrome-1921886.scope", text: scope("Chrome") },
  { id: "names-the-tag.service", text: service(`/usr/bin/echo LC_PRIME_SESSION=${THREAD}@us-metal02`, `"PATH=/usr/bin"`) },
  { id: "pi-rlm-kernel-3d7e5ee7-mx0tmlz3.scope", text: scope(relay(THREAD, 1)) },
  { id: "pi-rlm-kernel-3d7e5ee7-mx0tra9s.scope", text: scope(relay(THREAD, 2179)) },
  { id: "pi-rlm-kernel-3d7e5ee7-mx0trrvd.scope", text: scope(relay(OTHER, 1)) },
  { id: "symcov-other.service", text: service("/usr/bin/sh -c mix test", `"PATH=/usr/bin" "LC_PRIME_SESSION=${OTHER}@us-metal02"`) },
  { id: "symcov-pertest.service", text: service("/usr/bin/sh -c mix test", `"LC_PRIME_SESSION=${THREAD}@us-metal02" "PATH=/usr/bin"`) },
  { id: "untagged.service", text: service("/usr/bin/sleep 600", `"PATH=/usr/bin"`) },
];
const OWN = ["pi-rlm-kernel-3d7e5ee7-mx0tmlz3.scope", "pi-rlm-kernel-3d7e5ee7-mx0tra9s.scope", "symcov-pertest.service"];

function transientDir(): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "thread-units-"));
  const dir = join(root, "transient");
  mkdirSync(join(dir, "symcov-pertest.service.d"), { recursive: true });
  for (const file of FILES) writeFileSync(join(dir, file.id), file.text);
  return { root, dir };
}

test("a thread's units are its kernel scopes and the transient services that carry its tag on this box", () => {
  assert.deepEqual(unitsOf(FILES, THREAD), OWN);
  assert.deepEqual(unitsOf(FILES, OTHER), ["pi-rlm-kernel-3d7e5ee7-mx0trrvd.scope", "symcov-other.service"]);
  assert.deepEqual(unitsOf(FILES, "00000000-0000-4000-8000-000000000003"), []);
  assert.deepEqual(unitsOf([], THREAD), []);
});

// p481 (11-30): p466dd-fix0.service, a fixture server a job of thread 72ba1ed2 started, ran 15 h after the job, since a unit named only
// its thread. A unit now also names the chain of jobs it was started in, as systemd writes it in one quoted Environment line.
const tagged = (id: string, jobs: string, more = "") =>
  ({ id, text: service("/usr/bin/sleep 600", `"LC_PRIME_SESSION=${THREAD}@us-metal02" "LC_PRIME_JOB=${THREAD}:${jobs}"${more}`) });
const JOB_FILES: UnitFile[] = [
  tagged("job-12.service", "12"),
  tagged("job-12-keeps.service", "12", ` "UNIT_OUTLIVES_JOB=the parent walks this \\"server\\""`),
  tagged("job-12-40.service", "12/40"),
  tagged("job-12-40-keeps.service", "12/40", ` "UNIT_OUTLIVES_JOB=1"`),
  tagged("job-112.service", "112"),
  tagged("job-5-123.service", "5/123"),
  { id: "other-thread-12.service", text: service("/usr/bin/sleep 600", `"LC_PRIME_JOB=${OTHER}:12"`) },
  { id: "root-of-thread.service", text: service("/usr/bin/sleep 600", `"LC_PRIME_SESSION=${THREAD}@us-metal02"`) },
  { id: "names-the-job.service", text: service(`/usr/bin/echo LC_PRIME_JOB=${THREAD}:12`, `"PATH=/usr/bin"`) },
];

test("a finished job's units are the ones it and the jobs under it started, without its own units that outlive it", () => {
  assert.deepEqual(jobUnitsOf(JOB_FILES, THREAD, 12, "finished"), ["job-12.service", "job-12-40.service", "job-12-40-keeps.service"]);
  assert.deepEqual(jobUnitsOf(JOB_FILES, THREAD, 40, "finished"), ["job-12-40.service"]);
  assert.deepEqual(jobUnitsOf(JOB_FILES, THREAD, 123, "finished"), ["job-5-123.service"]);
  assert.deepEqual(jobUnitsOf(JOB_FILES, THREAD, 1, "finished"), [], "no job number is the start or the end of another");
  assert.deepEqual(jobUnitsOf(JOB_FILES, THREAD, 2, "finished"), []);
  assert.deepEqual(jobUnitsOf(JOB_FILES, OTHER, 12, "finished"), ["other-thread-12.service"]);
});

test("a removed job's units are all of them, the ones that outlive its finish too", () => {
  assert.deepEqual(jobUnitsOf(JOB_FILES, THREAD, 12, "removed"), ["job-12.service", "job-12-keeps.service", "job-12-40.service", "job-12-40-keeps.service"]);
  assert.deepEqual(jobUnitsOf(JOB_FILES, THREAD, 40, "removed"), ["job-12-40.service", "job-12-40-keeps.service"]);
});

// On 11-30 a `vite.mjs serve` ran 25.8 h in the kernel scope of the job 72ba1ed2:363976, 10 h after rlm.delete_subagent removed the job:
// the removal closed the kernel, and the scope lived on with the process a cell had left in it.
test("a removed job's units hold the kernel scopes of the conversations the removal closed, and a finished job's hold none", () => {
  const files = [...FILES, ...JOB_FILES];
  assert.deepEqual(jobUnitsOf(files, THREAD, 2179, "removed", [2179]), ["pi-rlm-kernel-3d7e5ee7-mx0tra9s.scope"]);
  assert.deepEqual(jobUnitsOf(files, THREAD, 12, "removed", [12, 40, 1]),
    ["pi-rlm-kernel-3d7e5ee7-mx0tmlz3.scope", "job-12.service", "job-12-keeps.service", "job-12-40.service", "job-12-40-keeps.service"]);
  assert.deepEqual(jobUnitsOf(files, THREAD, 2179, "finished"), []);
  assert.deepEqual(jobUnitsOf(files, THREAD, 217, "removed", [217]), [], "no conversation number is the start of another");
  assert.deepEqual(jobUnitsOf(files, OTHER, 1, "removed", [1]), ["pi-rlm-kernel-3d7e5ee7-mx0trrvd.scope"]);
});

// On 11-30 the rig container p224-rig of a duty job of agent factory had run 26 h with no connection, and carried no label of its job.
const container = (name: string, labels: Record<string, string>, restart = "no"): Container => ({ Name: `/${name}`, Config: { Labels: labels }, HostConfig: { RestartPolicy: { Name: restart } } });
const owner = { "ai.virev.owner": `${THREAD}@us-metal02` };
const CONTAINERS: Container[] = [
  container("rig-12", { ...owner, "ai.virev.job": `${THREAD}:12` }),
  container("rig-12-keeps", { ...owner, "ai.virev.job": `${THREAD}:12`, "ai.virev.outlives-job": "the parent walks it" }),
  container("rig-12-40", { ...owner, "ai.virev.job": `${THREAD}:12/40` }),
  container("rig-112", { ...owner, "ai.virev.job": `${THREAD}:112` }),
  container("rig-root", owner),
  container("standing-12", { ...owner, "ai.virev.job": `${THREAD}:12` }, "unless-stopped"),
  container("other-12", { "ai.virev.owner": `${OTHER}@us-metal02`, "ai.virev.job": `${OTHER}:12` }),
  container("no-labels", {}),
];

test("a job's containers follow the rule of its units, and an archived thread's are all the ones its conversations started", () => {
  assert.deepEqual(jobContainersOf(CONTAINERS, THREAD, 12, "finished"), ["rig-12", "rig-12-40"]);
  assert.deepEqual(jobContainersOf(CONTAINERS, THREAD, 12, "removed"), ["rig-12", "rig-12-keeps", "rig-12-40"]);
  assert.deepEqual(jobContainersOf(CONTAINERS, THREAD, 40, "finished"), ["rig-12-40"]);
  assert.deepEqual(jobContainersOf(CONTAINERS, THREAD, 1, "removed"), []);
  assert.deepEqual(threadContainersOf(CONTAINERS, THREAD), ["rig-12", "rig-12-keeps", "rig-12-40", "rig-112", "rig-root"], "a container with a restart policy is a standing service");
  assert.deepEqual(threadContainersOf(CONTAINERS, OTHER), ["other-12"]);
});

test("a job's end lists the labelled containers once and stops only its own", async () => {
  const root = mkdtempSync(join(tmpdir(), "job-containers-"));
  const calls = join(root, "calls");
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "inspect.json"), JSON.stringify(CONTAINERS));
  // A docker that writes down each call, lists two ids for `ps` and prints the containers for `inspect`.
  writeFileSync(join(root, "bin", "docker"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(calls)}\ncase $1 in ps) printf 'aaa\\nbbb\\n' ;; inspect) cat ${JSON.stringify(join(root, "inspect.json"))} ;; esac\nexit 0\n`);
  chmodSync(join(root, "bin", "docker"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${join(root, "bin")}:${before ?? ""}`;
  try {
    assert.deepEqual(await stopJobContainers(THREAD, 40, "finished"), ["rig-12-40"]);
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), ["ps -q --filter label=ai.virev.owner", "inspect aaa bbb", "stop rig-12-40"]);
    assert.deepEqual((await stopThreadContainers(OTHER)).sort(), ["other-12"]);
    writeFileSync(join(root, "bin", "docker"), "#!/bin/sh\nexit 1\n");
    assert.deepEqual(await stopJobContainers(THREAD, 12, "removed"), [], "a box whose docker does not answer stops nothing");
  } finally {
    if (before === undefined) delete process.env.PATH; else process.env.PATH = before;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a job's end asks the systemd user manager only about that job's units", { skip: process.platform !== "linux" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "job-units-"));
  const dir = join(root, "transient");
  mkdirSync(dir);
  for (const file of [...FILES, ...JOB_FILES]) writeFileSync(join(dir, file.id), file.text);
  const calls = join(root, "calls");
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "systemctl"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(calls)}\n[ "$2" = is-active ] && printf 'active\\ninactive\\n'\nexit 0\n`);
  chmodSync(join(root, "bin", "systemctl"), 0o755);
  const before = { path: process.env.PATH, runtime: process.env.XDG_RUNTIME_DIR };
  process.env.PATH = `${join(root, "bin")}:${before.path ?? ""}`;
  process.env.XDG_RUNTIME_DIR = root;
  try {
    assert.deepEqual(await stopJobUnits(THREAD, 7, "finished", [], dir), []);
    assert.equal(existsSync(calls), false, "a job with no unit costs the manager no call");
    assert.deepEqual(await stopJobUnits(THREAD, 40, "removed", [], dir), ["job-12-40-keeps.service"], "a unit that already ended is left out");
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), ["--user is-active -- job-12-40-keeps.service job-12-40.service", "--user stop -- job-12-40-keeps.service"]);
  } finally {
    if (before.path === undefined) delete process.env.PATH; else process.env.PATH = before.path;
    if (before.runtime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before.runtime;
    rmSync(root, { recursive: true, force: true });
  }
});

test("an archive whose is-active read fails stops every unit of the thread, and a stop that fails throws with the units", { skip: process.platform !== "linux" }, async () => {
  const { root, dir } = transientDir();
  const calls = join(root, "calls");
  // The manager under load on 12-05: is-active prints nothing and fails; stop of the service fails too in the second round.
  mkdirSync(join(root, "bin"));
  const fake = (stopFails: string) =>
    writeFileSync(join(root, "bin", "systemctl"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(calls)}\n[ "$2" = is-active ] && exit 1\n[ "$4" = "${stopFails}" ] && exit 1\nexit 0\n`);
  fake("none");
  chmodSync(join(root, "bin", "systemctl"), 0o755);
  const before = { path: process.env.PATH, runtime: process.env.XDG_RUNTIME_DIR };
  process.env.PATH = `${join(root, "bin")}:${before.path ?? ""}`;
  process.env.XDG_RUNTIME_DIR = root;
  try {
    assert.deepEqual(await stopThreadUnits(THREAD, dir), OWN, "with no state read every unit gets a stop");
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [`--user is-active -- ${OWN.join(" ")}`, ...OWN.map(unit => `--user stop -- ${unit}`)]);
    fake(OWN[2]!);
    chmodSync(join(root, "bin", "systemctl"), 0o755);
    await assert.rejects(stopThreadUnits(THREAD, dir), new RegExp(`stop failed for ${OWN[2]!.replace(".", "\\.")} after is-active gave no state per unit; stopped 2`));
  } finally {
    if (before.path === undefined) delete process.env.PATH; else process.env.PATH = before.path;
    if (before.runtime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before.runtime;
    rmSync(root, { recursive: true, force: true });
  }
});

test("the unit files read for a thread are every transient service and the kernel scopes that carry the start of its id", async () => {
  const { root, dir } = transientDir();
  try {
    const files = await readUnitFiles(dir, THREAD);
    assert.deepEqual(files, FILES.filter(file => file.id !== "app-com.google.Chrome-1921886.scope"));
    assert.deepEqual((await readUnitFiles(dir, "00000000-0000-4000-8000-000000000003")).map(file => file.id), FILES.filter(file => file.id.endsWith(".service")).map(file => file.id));
    assert.deepEqual(await readUnitFiles(join(root, "no-such-folder"), THREAD), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an archive asks the systemd user manager only about the thread's own units, and nothing for a thread that has none", { skip: process.platform !== "linux" }, async () => {
  const { root, dir } = transientDir();
  const calls = join(root, "calls");
  // A systemctl that writes down each call. It answers is-active as the manager does, one state per unit in the order asked.
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "systemctl"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(calls)}\n[ "$2" = is-active ] && printf 'active\\ninactive\\nactivating\\n'\nexit 0\n`);
  chmodSync(join(root, "bin", "systemctl"), 0o755);
  const before = { path: process.env.PATH, runtime: process.env.XDG_RUNTIME_DIR };
  process.env.PATH = `${join(root, "bin")}:${before.path ?? ""}`;
  process.env.XDG_RUNTIME_DIR = root;
  try {
    assert.deepEqual(await stopThreadUnits("00000000-0000-4000-8000-000000000003", dir), []);
    assert.equal(existsSync(calls), false, "a thread with no unit costs the manager no call");
    assert.deepEqual(await stopThreadUnits(THREAD, dir), [OWN[0], OWN[2]], "the scope whose kernel already ended is not active and is left out");
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [`--user is-active -- ${OWN.join(" ")}`, `--user stop -- ${OWN[0]}`, `--user stop -- ${OWN[2]}`]);
  } finally {
    if (before.path === undefined) delete process.env.PATH; else process.env.PATH = before.path;
    if (before.runtime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before.runtime;
    rmSync(root, { recursive: true, force: true });
  }
});
