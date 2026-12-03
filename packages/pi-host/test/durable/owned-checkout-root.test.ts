// 12-03 (p551): a blind run's driver makes its checkout copy under a fence.ts CHECKOUT_ROOTS folder, /drive2/sieun/checkouts/<word>-<nn>/<repo>,
// and board.own refused that path, so no job's end could delete the copy. board.own (skills/board `_owned_roots`) and the job end
// (legacy/prime/user-history/src/job-leftovers.ts `ownedRoots`, which pi-host's rlm.ts `endJob` runs) now both take it, and must agree.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { CHECKOUT_ROOTS } from "../../src/durable/fence.ts";

const REPO = resolve(import.meta.dirname, "../../../..");
const leftovers = () => import("../../../../legacy/prime/user-history/src/job-leftovers.ts");

test("board.own and a job's end take the same roots, the fence's checkout copy roots among them", async t => {
  const home = mkdtempSync(join(tmpdir(), "owned-roots-"));
  const saved = process.env.HOME;
  t.after(() => { process.env.HOME = saved; rmSync(home, { recursive: true, force: true }); });
  process.env.HOME = home;
  const { ownedRoots } = await leftovers();
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home };
  const board = JSON.parse(execFileSync("python3", ["-c",
    "import importlib.util, json, sys; spec = importlib.util.spec_from_file_location('b', sys.argv[1]); m = importlib.util.module_from_spec(spec); " +
    "spec.loader.exec_module(m); print(json.dumps(m._owned_roots()))", join(REPO, "skills/board/src/board/__init__.py")], { env, encoding: "utf8" }));
  assert.deepEqual(board, [...ownedRoots()]);
  for (const root of CHECKOUT_ROOTS) assert.ok(ownedRoots().includes(root), `${root} is not an owned root`);
});

test("a job's end deletes the checkout copy its record names below a checkout root and never the root", { skip: process.platform !== "linux" }, async t => {
  const home = mkdtempSync(join(tmpdir(), "owned-checkout-"));
  // Outside /tmp and the test's HOME, so only the checkout root makes the copy ownable.
  const root = mkdtempSync("/var/tmp/owned-checkout-root-");
  const saved = process.env.HOME;
  CHECKOUT_ROOTS.push(root);
  t.after(() => {
    CHECKOUT_ROOTS.splice(CHECKOUT_ROOTS.indexOf(root), 1);
    process.env.HOME = saved;
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  process.env.HOME = home;
  const { endLeftovers, leftoverSource } = await leftovers();
  const job = join(home, ".prime", "agent", "session-artifacts", "01a14210-4e7d-72c3-aa67-e3d476f4e728", "sub-5517f00d");
  mkdirSync(job, { recursive: true });
  await new Promise(done => setTimeout(done, 20));
  const run = join(root, "blind-01");
  mkdirSync(join(run, "sieun-pi", ".git"), { recursive: true });
  writeFileSync(join(run, "sieun-pi", "AGENTS.md"), "x");
  const other = join(root, "blind-02");
  mkdirSync(other);
  writeFileSync(join(job, "owned.json"), JSON.stringify({ paths: [run, root, "/var/tmp"], units: [] }));
  const left = await endLeftovers(leftoverSource, [job]);
  assert.deepEqual([...left.owned], [run]);
  assert.ok(!existsSync(run), "the owned copy is still there");
  assert.ok(existsSync(other) && existsSync(root), "the job's end deleted a path its record does not own");
});
