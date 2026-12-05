/**
 * The pool views the server keeps (server/accounts.ts `KeptViews`): a chip's read answers at once from the kept view, also as the first read
 * after a restart, and the pool's new view comes behind it as an `accounts` event. Before, a read with no pool reading waited for one: on
 * 12-03 a chip's pool read took 562 to 1,631 ms on first reads, and 172 ms 7 s after a hand-over.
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
/** A chip's read, which takes a view kept before a pool change at once (`kept=1`). */
const PATH = "/api/accounts?thread=ag_vent&model=claude-opus-5-5&kept=1";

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
      kept = await first.get<AccountsView>(PATH);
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
      const answer = await second.get<AccountsView>(PATH);
      const ms = performance.now() - began;
      assert.ok(ms < 1000, `the first read after the restart took ${Math.round(ms)} ms; it waited for the pool`);
      assert.deepEqual(withoutTime(answer), withoutTime(kept), "it answers the view the first server kept");
      assert.equal(answer.checkedAt, kept.checkedAt, "with the time the pool gave it");
      const pushed = await live.waitFor((event: LiveEvent) => event.type === "accounts" && event.thread === "ag_vent", 20_000);
      assert.ok(pushed.type === "accounts");
      assert.equal(pushed.model, "claude-opus-5-5");
      assert.equal(fiveHours(pushed.view, "claude-ready"), 77, "the event carries the pool's new reading");
      assert.equal(pushed.view.model?.id, answer.model?.id, "and the thread's model, as the read answers it");
      const again = await second.get<AccountsView>(PATH);
      assert.equal(fiveHours(again, "claude-ready"), 77, "the next read answers the new view");
    } finally {
      process.env.PI_POOL_BIN = bin;
      await second.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("after a pin a chip's read answers the kept view at once and the pin comes as an accounts event, while a page's read waits for it", async () => {
  const s = await start();
  const bin = process.env.PI_POOL_BIN;
  const slowDir = mkdtempSync(join(tmpdir(), "apps-chat-slow-pool-"));
  try {
    await s.send("POST", "/api/fixture/pi-pool/reset");
    const path = "/api/accounts?thread=dm_frontend-bro";
    const chip = path + "&kept=1";
    const pinOf = (view: AccountsView) => view.providers.find(entry => entry.provider === "anthropic")!.poolPin;
    const before = await s.get<AccountsView>(chip);
    assert.notEqual(pinOf(before), "claude-ready");
    await s.get<AccountsView>(path);
    const pinned = await s.send<AccountsView>("POST", "/api/accounts", { action: "pin", provider: "anthropic", account: "claude-ready" });
    assert.equal(pinned.status, 200);
    assert.equal(pinOf(pinned.body), "claude-ready", "the action's own answer carries the pin");
    // Until 12-05 the pin dropped every kept view, and a chip's read after his login on 12-04 waited 744 ms for the pool.
    const slow = join(slowDir, "slow-pi-pool");
    writeFileSync(slow, `#!/bin/sh\nsleep ${SLOW_POOL_SEC}\nexec '${bin}' "$@"\n`);
    chmodSync(slow, 0o755);
    process.env.PI_POOL_BIN = slow;
    const live = await s.live();
    const began = performance.now();
    const answer = await s.get<AccountsView>(chip);
    const ms = performance.now() - began;
    assert.ok(ms < 1000, `the chip's read after the pin took ${Math.round(ms)} ms; it waited for the pool`);
    assert.deepEqual(withoutTime(answer), withoutTime(before), "it answers the view kept before the pin");
    const pushed = await live.waitFor((event: LiveEvent) => event.type === "accounts" && event.thread === "dm_frontend-bro", 20_000);
    assert.ok(pushed.type === "accounts");
    assert.equal(pinOf(pushed.view), "claude-ready", "the event carries the pool's view after the pin");
    assert.ok(Date.parse(pushed.view.checkedAt) > Date.parse(answer.checkedAt), "with a newer checkedAt, the views' revision");
    process.env.PI_POOL_BIN = bin;
    await s.send("POST", "/api/accounts", { action: "unpin", provider: "anthropic" });
    const page = await s.get<AccountsView>(path);
    assert.notEqual(pinOf(page), "claude-ready", "a read with no kept=1, as the Accounts page's, waits for the pool after a change");
  } finally {
    process.env.PI_POOL_BIN = bin;
    await s.close();
    rmSync(slowDir, { recursive: true, force: true });
  }
});
