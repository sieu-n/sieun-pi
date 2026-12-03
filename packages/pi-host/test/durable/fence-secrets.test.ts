/**
 * A test agent's fence hides every .env file of his checkouts, and finding them never holds pi-host's loop. From 08:30Z to 10:28Z 12-02 the
 * fence's synchronous readdir walk of ~/src and ~/Documents/Github, run again once its list was a minute old, made 58 of 67 loop stall
 * lines (55.6 of 63.5 s), about one 1 s stall a minute while a blind set ran (p531). Here each readdirSync inside the test checkout sleeps
 * 300 ms, so a walk on the loop shows as a fenceOf call that takes seconds.
 */
import { strict as assert } from "node:assert";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import * as fence from "../../src/durable/fence.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-fence-secrets-")));
after(() => rmSync(home, { recursive: true, force: true }));

const SLOW_MS = 300;
/** The bound the stall goal sets for a cheap command during a read is 300 ms (cold-tree.test.ts); this asks for 200. */
const HELD_MS = 200;

test("a fence whose secret list is a minute old serves that list at once and finds a new .env file on a walk off the loop", async () => {
  const app = join(home, "src", "app");
  for (let i = 0; i < 6; i++) mkdirSync(join(app, `part${i}`, "src"), { recursive: true });
  writeFileSync(join(app, ".env"), "SECRET=1\n");
  const agent = { agent: "ag_fence-secrets", dir: join(home, "agent") };
  const ready = (fence as { secretsReady?: (home: string) => Promise<void> }).secretsReady;
  await ready?.(home);
  assert.ok(fence.fenceOf(agent, { cwd: app }, home, "linux").hidden.includes(join(app, ".env")));

  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const readdirSync = fs.readdirSync;
  fs.readdirSync = ((path: fs.PathLike, ...rest: unknown[]) => {
    if (String(path).startsWith(app)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SLOW_MS);
    return (readdirSync as (path: fs.PathLike, ...rest: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readdirSync;
  syncBuiltinESMExports();
  try {
    writeFileSync(join(app, "part3", "src", ".env.local"), "SECRET=2\n");
    mock.timers.tick(61_000);
    const from = performance.now();
    const stale = fence.fenceOf(agent, { cwd: app }, home, "linux");
    const heldMs = performance.now() - from;
    assert.ok(heldMs < HELD_MS, `fenceOf held the loop ${Math.round(heldMs)} ms walking the checkouts`);
    assert.ok(stale.hidden.includes(join(app, ".env")), "the kept list is served");

    const end = performance.now() + 10_000;
    while (!fence.fenceOf(agent, { cwd: app }, home, "linux").hidden.includes(join(app, "part3", "src", ".env.local"))) {
      assert.ok(performance.now() < end, "the walk behind never found the new .env.local");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  } finally {
    fs.readdirSync = readdirSync;
    syncBuiltinESMExports();
    mock.timers.reset();
  }
});
