# Red test files after an apps/chat release

`node scripts/release-apps-chat.mjs <sha>` puts a release live on the type checks, `fixture.test.ts` and the boot check. Once the release serves, it runs the apps/chat test files that changed since the release before, or that import or name a file that did. These tests stop no release.

The log's last lines list each red test file with its failing test, the last commit that changed the test file and up to 5 commits that changed a file it imports, which are the likely causes. They also list each file that flaked and each that passed when run alone.

- A file marked `red from this range` broke in this release, so the job that released it fixes it.
- A file marked `red before this range` was red on the release before too, so the job sends it to its parent.

The same list is in `<release>/test-reds.json`, which reads `"done": false` while the tests run, and one line per release goes to `~/work/apps-chat-release-tests/last.jsonl`. The header of `scripts/release-apps-chat.mjs` has the details.

Agent factory's Area review counts every file whose last run failed until a later release runs it green.

## A test that flakes at box load

A test that fails in the release run and passes alone, or fails only while us-metal02 is busy, gets a fix job at once.
Left for the next daily run to watch, it stays red for another day, as first-hello.spec.ts did in 9 of 14 runs at load 480 to 615.

- The fix makes the test wait for the real event it needs, such as the page's GET of the thread's items, never for a fixed time.
- A test that times work compares CPU time from `process.cpuUsage()` against a control run in the same process, as `apps/chat/test/server/usage-restore.test.ts` and `packages/pi-host/test/durable/cache-shape.test.ts` do.
- A longer timeout or a retry is no fix, because a load of 250 to 650 on 80 cores stretches any wall-clock bound.

To reproduce such a flake, never make load with busy loops, `yes` or a stress tool, because that stalls every agent on the box.
On 12-05 one job's 120 or so busy loops took the load as high as 781, and two Prime workers stalled for 21 s and 13.6 s.

- Rerun the test many times at the box's real load, and print the load from `/proc/loadavg` beside each result.
- Put a delay at the wait you suspect, as the first-hello.spec.ts fix did with a 2.5 s delay in the test's route handler, which failed the old spec every time.
- Run the test's own timing under a fake clock.
