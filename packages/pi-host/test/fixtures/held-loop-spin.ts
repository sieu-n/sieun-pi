/**
 * A process that starts the held-loop watch (`src/held-loop.ts`) with a 1 s threshold, then holds its loop for good in
 * `spinForHeldLoopTest`, which allocates Buffers outside the heap as pi-host's runaway of 12-01 did. held-loop.test.ts reads its stderr.
 */
const { watchHeldLoop } = await import("../../src/held-loop.ts");
watchHeldLoop({ heldMs: 1_000, everyMs: 1_000, checkMs: 250 });
const kept: Buffer[] = [];
function spinForHeldLoopTest(): never {
  for (;;) {
    kept.push(Buffer.alloc(1024));
    if (kept.length > 10_000) kept.length = 0;
  }
}
process.stderr.write("spinning\n");
setTimeout(spinForHeldLoopTest, 300);
