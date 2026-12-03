# Red test files after an apps/chat release

`node scripts/release-apps-chat.mjs <sha>` puts a release live on the type checks, `fixture.test.ts` and the boot check. Once the release serves, it runs the apps/chat test files that changed since the release before, or that import or name a file that did. These tests stop no release.

The log's last lines list each red test file with its failing test, the last commit that changed the test file and up to 5 commits that changed a file it imports, which are the likely causes. They also list each file that flaked and each that passed when run alone.

- A file marked `red from this range` broke in this release, so the job that released it fixes it.
- A file marked `red before this range` was red on the release before too, so the job sends it to its parent.

The same list is in `<release>/test-reds.json`, which reads `"done": false` while the tests run, and one line per release goes to `~/work/apps-chat-release-tests/last.jsonl`. The header of `scripts/release-apps-chat.mjs` has the details.

Agent factory's Area review counts every file whose last run failed until a later release runs it green.
