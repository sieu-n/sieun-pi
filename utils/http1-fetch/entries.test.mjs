/**
 * Every long-lived Node service of sieun-pi imports http1-fetch.mjs first, and so does every other file that aborts a fetch with a body,
 * so no process of ours sends such a fetch over HTTP/2 (nodejs/node#67363 held pi-host's loop 13 min on 12-01, http1-fetch.mjs).
 * The check itself is entryProblems in entries.mjs, which the pre-push hook also runs on each pushed tip.
 *
 * It reads the files of the checkout it sits in, or of one commit when HTTP1_FETCH_REPO and HTTP1_FETCH_SHA name it, which is how
 * scripts/release-apps-chat.mjs, scripts/install-pi-host-box.mjs and scripts/release-chat.mjs run it on the commit they release.
 *
 *   node --test --test-force-exit utils/http1-fetch/entries.test.mjs
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { entryProblems, filesAt, filesInCheckout } from "./entries.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { HTTP1_FETCH_REPO: REPO, HTTP1_FETCH_SHA: SHA } = process.env;
const problems = entryProblems(REPO && SHA ? filesAt(REPO, SHA) : filesInCheckout(root));

test("each service entry imports utils/http1-fetch/http1-fetch.mjs before any other module", () => {
  assert.deepEqual(problems.entries, [], `\n${problems.entries.join("\n")}`);
});

test("each file that imports http1-fetch.mjs imports it first", () => {
  assert.deepEqual(problems.order, [], `\n${problems.order.join("\n")}`);
});

test("each fetch that passes a signal and a body runs in a process that imported http1-fetch.mjs", () => {
  assert.deepEqual(problems.uploads, [], `\n${problems.uploads.join("\n")}`);
});
