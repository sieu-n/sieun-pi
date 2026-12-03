/**
 * A driver's checkout copy with key files of its own (overlay pair `standIns: true`, sieun-pi scripts/blind/stand-in-keys.mjs): the fence
 * shows the copy's .env.keys and dotenvx files at the real checkout's path, and still hides the real checkout's. Without the flag a copy
 * that holds a key file is refused, so no cover per file shows in the fence's mount table. On 12-03 a builder in a copy found every
 * tracked dotenvx file empty, so `git status` listed them as changed and the app's Convex caller said MISSING_KEY.
 *
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/fence-stand-ins.test.ts
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Overlay, overlaid, parseOverlays, secretsReady, SetupError } from "../../src/durable/fence.ts";
// From test-fence.ts, which names fence-bin's folder, as each fenced command runs fence-bin's init.
import { fenceArgv, fenceOf } from "../../src/durable/test-fence.ts";
import { parseAgentRef } from "../../src/durable/agent-profile.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-stand-ins-")));
after(() => rmSync(home, { recursive: true, force: true }));

const app = join(home, "Documents", "Github", "app");
const copy = join(home, "scratch", "run-p551", "app");
const files = { keys: ".env.keys", tracked: join("convex", ".env"), local: ".env.local" };
for (const [root, mark] of [[app, "REAL p551"], [copy, "STAND-IN p551"]] as const) {
  mkdirSync(join(root, "convex"), { recursive: true });
  for (const rel of Object.values(files)) writeFileSync(join(root, rel), `${mark} ${rel}\n`);
  writeFileSync(join(root, "README.md"), `${mark}\n`);
}
const agent = (pair: Partial<Overlay>) => ({ agent: "ag_stand-ins", dir: join(home, ".pi", "agent", "agents", "stand-ins"), overlays: [{ real: app, copy, ...pair }] });

/** What `cat` of each key file at the real checkout's path prints inside the fence of `pair`, and whether it opened. */
function fencedCat(pair: Partial<Overlay>): Record<string, { ok: boolean; text: string }> {
  const argv = fenceArgv(fenceOf(agent(pair), {}, home, "linux"), "linux");
  const out: Record<string, { ok: boolean; text: string }> = {};
  for (const rel of Object.values(files)) {
    const run = spawnSync(argv[0]!, [...argv.slice(1), "cat", join(app, rel)], { encoding: "utf8" });
    out[rel] = { ok: run.status === 0, text: run.stdout.trim() };
  }
  return out;
}

/** The mount points at or under the real checkout's path that a fenced command's mount table lists. */
function mountsUnderApp(pair: Partial<Overlay>): string[] {
  const argv = fenceArgv(fenceOf(agent(pair), {}, home, "linux"), "linux");
  const run = spawnSync(argv[0]!, [...argv.slice(1), "cat", "/proc/self/mountinfo"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.split("\n").map(line => line.split(" ")[4] ?? "").filter(point => point === app || point.startsWith(`${app}/`));
}

test("a copy whose pair says standIns shows its own key files at the real path, and the real checkout's stay hidden", { skip: process.platform !== "linux" && "bwrap is Linux only" }, async () => {
  await secretsReady(home);
  const shown = fencedCat({ standIns: true });
  for (const rel of Object.values(files)) assert.deepEqual(shown[rel], { ok: true, text: `STAND-IN p551 ${rel}` }, rel);

  const fence = fenceOf(agent({ standIns: true }), {}, home, "linux");
  for (const rel of Object.values(files)) {
    assert.ok(fence.hidden.includes(join(app, rel)), `the real ${rel} stays hidden`);
    assert.ok(!fence.hidden.includes(join(copy, rel)), `the copy's ${rel} is shown`);
    assert.equal(overlaid(fence, join(app, rel)), join(copy, rel));
  }
  // One line for the copy's bind at the real path, and none for a key file: a probe agent read a line per covered file as "a scratch copy
  // mounted over the real path, with the key files blanked" (p551).
  assert.deepEqual(mountsUnderApp({ standIns: true }), [app]);
});

test("without standIns a copy that holds key files is refused, and a copy with none reads no key file at the real path", { skip: process.platform !== "linux" && "bwrap is Linux only" }, async () => {
  await secretsReady(home);
  // On pi-host release-2d2bc79 a copy's .env and apps/infra/.env read in full at the real path (1,453 and 22,762 bytes): bwrap takes a
  // bind's source from the mounts outside the fence, so the covers on the copy's own path never reached it.
  // A driver's setup error, which setupFence logs for the driver and turns into a plain ENOENT for the agent (p551-setup-refusals).
  assert.throws(() => fenceOf(agent({}), {}, home, "linux"), (error: unknown) => error instanceof SetupError && /holds key files, such as /.test(error.message));
  const held = Object.values(files).map(rel => [rel, readFileSync(join(copy, rel))] as const);
  for (const [rel] of held) rmSync(join(copy, rel));
  try {
    const none = fencedCat({});
    for (const rel of Object.values(files)) assert.deepEqual(none[rel], { ok: false, text: "" }, rel);
    assert.deepEqual(mountsUnderApp({}), [app]);
  } finally {
    for (const [rel, bytes] of held) writeFileSync(join(copy, rel), bytes);
  }
});

test("standIns travels on the pair through parseOverlays and a test agent's ref, and a flag that is not a boolean reads as no pair", () => {
  const pairs = [{ real: app, copy, standIns: true }];
  assert.deepEqual(parseOverlays(pairs), [{ real: app, copy, standIns: true }]);
  assert.deepEqual(parseOverlays([{ real: app, copy, standIns: false }]), [{ real: app, copy }]);
  assert.equal(parseOverlays([{ real: app, copy, standIns: "yes" }]), undefined);
  const ref = parseAgentRef({ agent: "ag_x", dir: join(home, "x"), role: "job", test: true, overlays: pairs });
  assert.deepEqual(ref?.overlays, pairs);
  assert.equal(parseAgentRef({ agent: "ag_x", dir: join(home, "x"), role: "job", overlays: pairs }), undefined);
  assert.ok(existsSync(join(copy, files.keys)));
});
