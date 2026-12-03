/**
 * The pool views the server keeps (server/accounts.ts `KeptViews`): a chip's read answers at once from the kept view, also as the first read
 * after a restart, and the pool's new view comes behind it as an `accounts` event. Before, a read with no pool reading waited for one: on
 * 12-03 GET /api/accounts/views took 562 to 1,631 ms on first reads, and 172 ms 7 s after a hand-over.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AccountsView } from "../../web/src/lib/api/shared/types.ts";
import type { LiveEvent } from "../../web/src/lib/api/types.ts";
import { forgetAccountReadings } from "../../../../legacy/prime/user-history/src/chat-pool.ts";
import { KEPT_VIEWS_FILE } from "../../server/accounts.ts";
import { start, until } from "./helpers.ts";

/** How long the slow pool takes for each command, past the answer time the test allows. */
const SLOW_POOL_SEC = 2;
const PATH = "/api/accounts/views?thread=ag_vent&model=claude-opus-5-5";

const fiveHours = (view: AccountsView, id: string): number | undefined =>
  view.providers.flatMap(entry => entry.rows).find(row => row.id === id)?.windows.find(window => window.label === "5h")?.pct;
const withoutTime = (view: AccountsView) => ({ ...view, checkedAt: "" });

/** Sets claude-ready's 5-hour use in the fake pool's state, as pi-pool changes on its own with no call of the server. */
function setFiveHours(pct: number): void {
  const file = join(process.env.PI_POOL_DIR!, "fake-pi-pool.json");
  const state = JSON.parse(readFileSync(file, "utf8")) as { accounts: { id: string; session_pct: number }[] };
  state.accounts.find(account => account.id === "claude-ready")!.session_pct = pct;
  writeFileSync(file, JSON.stringify(state));
}

test("after a restart a chip's read answers from the kept view at once, and the pool's change comes as an accounts event", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "apps-chat-kept-"));
  const bin = process.env.PI_POOL_BIN;
  try {
    const first = await start({ dataDir });
    let kept: AccountsView;
    try {
      kept = (await first.get<{ views: AccountsView[] }>(PATH)).views[0]!;
      await until(async () => existsSync(join(dataDir, KEPT_VIEWS_FILE)), Boolean);
    } finally {
      await first.close();
    }
    // A new process holds no pool reading, but both servers here share this process's reader. The forget that empties it also reaches the
    // stopped server's kept views, which a stopped process never hears, so the test puts their file back after it.
    const file = join(dataDir, KEPT_VIEWS_FILE);
    const saved = readFileSync(file, "utf8");
    forgetAccountReadings();
    await new Promise(resolve => setTimeout(resolve, 200));
    writeFileSync(file, saved);
    const second = await start({ dataDir });
    try {
      setFiveHours(77);
      const slow = join(dataDir, "slow-pi-pool");
      writeFileSync(slow, `#!/bin/sh\nsleep ${SLOW_POOL_SEC}\nexec '${process.env.PI_POOL_BIN}' "$@"\n`);
      chmodSync(slow, 0o755);
      process.env.PI_POOL_BIN = slow;
      const live = await second.live();
      const began = performance.now();
      const answer = (await second.get<{ views: AccountsView[] }>(PATH)).views[0]!;
      const ms = performance.now() - began;
      assert.ok(ms < 1000, `the first read after the restart took ${Math.round(ms)} ms; it waited for the pool`);
      assert.deepEqual(withoutTime(answer), withoutTime(kept), "it answers the view the first server kept");
      assert.equal(answer.checkedAt, kept.checkedAt, "with the time the pool gave it");
      const pushed = await live.waitFor((event: LiveEvent) => event.type === "accounts" && event.thread === "ag_vent", 20_000);
      assert.ok(pushed.type === "accounts");
      assert.equal(pushed.model, "claude-opus-5-5");
      assert.equal(fiveHours(pushed.view, "claude-ready"), 77, "the event carries the pool's new reading");
      assert.equal(pushed.view.model?.id, answer.model?.id, "and the thread's model, as the read answers it");
      const again = (await second.get<{ views: AccountsView[] }>(PATH)).views[0]!;
      assert.equal(fiveHours(again, "claude-ready"), 77, "the next read answers the new view");
    } finally {
      process.env.PI_POOL_BIN = bin;
      await second.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a pick or a pin drops the kept views, so the read after it shows the change", async () => {
  const s = await start();
  try {
    await s.send("POST", "/api/fixture/pi-pool/reset");
    const path = "/api/accounts?thread=dm_frontend-bro";
    const before = await s.get<AccountsView>(path);
    assert.deepEqual(before.providers.find(entry => entry.provider === "openai-codex")!.resolution!.selection, { mode: "auto" });
    const used = await s.send("POST", "/api/accounts", { action: "use", provider: "openai-codex", account: "codex-ready", id: "dm_frontend-bro" });
    assert.equal(used.status, 200);
    const after = await s.get<AccountsView>(path);
    assert.deepEqual(after.providers.find(entry => entry.provider === "openai-codex")!.resolution!.selection, { mode: "manual", account_id: "codex-ready" });
    const pinned = await s.send<AccountsView>("POST", "/api/accounts", { action: "pin", provider: "anthropic", account: "claude-ready" });
    assert.equal(pinned.status, 200);
    const read = await s.get<AccountsView>(path);
    assert.equal(read.providers.find(entry => entry.provider === "anthropic")!.poolPin, "claude-ready", "a pool-wide change shows in every thread's next read");
  } finally {
    await s.close();
  }
});
