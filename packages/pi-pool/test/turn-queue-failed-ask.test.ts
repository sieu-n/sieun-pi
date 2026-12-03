/**
 * A turn-queue ask that fails tells the run nothing about its place, so the run reads turns.json before it goes. At 17:28:15Z on
 * 12-02, after a 12 s stall of us-metal02, 31 queued pi-host runs in 7 trees got a failed `admit`, read it as an open working slot,
 * ended their polls with TURN_OPEN_TEXT and spent a retry, while turns.json still held each one in line (work thread 2f9848c0 among
 * them; its run started 211 s later at the same place). The extension's `admitWait` (../src/core/turns.ts) already reads the place.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { TurnQueue, type PoolExec } from "../src/durable/pool-provider.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-pool-turn-queue-failed-ask-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const key = { root: "pi-durable:tree", session: "run-1" };
const ASKED_LONG_AGO = 0;

/** A hook whose every `admit` fails the way turns.py does when turns.lock stays busy past LOCK_TIMEOUT: exit 1, a traceback. */
const failingAdmit = (asked: string[][]): PoolExec => (_file, args, _options, callback) => {
  asked.push([...args]);
  const error = Object.assign(new Error("Command failed"), { code: 1 });
  callback(error, "", "TimeoutError: could not lock /pool/turns.lock\n");
  return undefined;
};

function queueWith(turns: unknown, asked: string[][]): TurnQueue {
  const turnsFile = join(dir, `turns-${asked.length}-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(turnsFile, JSON.stringify(turns));
  return new TurnQueue({ bin: "/bin/false", turnsFile, exec: failingAdmit(asked) });
}

test("a failed ask of a run still queued keeps the run waiting, so its poll ends with no TURN_OPEN_TEXT", async () => {
  const asked: string[][] = [];
  const turns = queueWith({ working: {}, queued: { "run-1": { tree: key.root, since: 1, pid: process.pid } } }, asked);
  const place = await turns.poll(key, ASKED_LONG_AGO);
  assert.equal(asked.filter(args => args.includes("admit")).length, 1, "the poll asked once, as WAIT_ASK_MS had passed");
  assert.equal(place.kind, "wait", "turns.json still holds the run in line");
  assert.equal(turns.holds(key.session), false);
});

test("a failed ask of a run that turns.json shows working goes with its slot held", async () => {
  const asked: string[][] = [];
  const turns = queueWith({ working: { "run-1": { tree: key.root, kind: "slot", since: 1 } }, queued: {} }, asked);
  assert.equal((await turns.enter(key)).kind, "go");
  assert.equal(turns.holds(key.session), true, "the next request renews this slot instead of asking for another");
});

test("a failed ask of a run with no entry still goes, fail open as before", async () => {
  const asked: string[][] = [];
  const turns = queueWith({ working: {}, queued: {} }, asked);
  assert.equal((await turns.enter(key)).kind, "go");
  assert.equal(turns.holds(key.session), false);
});
