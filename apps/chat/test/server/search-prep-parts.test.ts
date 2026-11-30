/**
 * A search's split names where its `prep` went, part by part. On 11-29 one first search of a Cmd K session in five spent 10 to 30 ms in
 * prep on us-metal02 against 0.5 ms for the keystrokes after it, and the request log gave only the total (~/work/p279-search/first-call/).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/search-prep-parts.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { SearchSplit } from "../../server/search-engine.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start();
});
after(() => s.close());

test("a search's split carries each part of its prep, and the parts add up to the prep", async () => {
  const split: SearchSplit = {};
  await s.app.search.run({ q: "wombat" }, split);
  const parts = ["pParse", "pTests", "pRooms", "pRoots", "pWhere"];
  for (const part of parts) assert.equal(typeof split[part], "number", `split has no ${part}: ${JSON.stringify(split)}`);
  const sum = parts.reduce((total, part) => total + split[part]!, 0);
  assert.ok(Math.abs(sum - split.prep!) < 0.1, `parts add to ${sum} ms against prep ${split.prep} ms`);
});
