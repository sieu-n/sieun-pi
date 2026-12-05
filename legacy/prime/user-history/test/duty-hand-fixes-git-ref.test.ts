// Guards the d3 miscount of 12-05 08:0xZ: the git ref reads ran after the source deadline aborted, read as missing refs, and counted 4 faults as jobless.
import assert from "node:assert/strict";
import { test } from "node:test";
import { gitRefMissing } from "../scripts/duties/hand-fixes.ts";

test("a missing ref (git exit 1) reads as false", () => {
  assert.equal(gitRefMissing(new Error("git exit 1: ")), false);
});

test("an aborted or failed git read throws, so the board source fails loudly", () => {
  const abort = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  assert.throws(() => gitRefMissing(abort), /aborted/);
  assert.throws(() => gitRefMissing(new Error("git exit 128: fatal: not a git repository")), /exit 128/);
});
