/**
 * A page asks with `greet=ask` to get its hello only once it says the socket opened (`greet`), so a try it dropped before it opened costs
 * the server no hello. On 12-03 his hidden page nzkyiycu opened 6 sockets in 26 s, and each got a hello of 166 to 264 KB it never read.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/greet.test.ts
 */
import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { start, type Running } from "./helpers.ts";

let s: Running;
after(async () => s?.close());

test("a socket that asked with greet=ask gets no hello until it says greet, and one that did not ask gets it at once", async () => {
  s = await start();
  const asked = await s.live("?greet=ask");
  await new Promise(resolve => setTimeout(resolve, 1_500));
  assert.equal(asked.events.some(e => e.type === "hello"), false, "no hello before greet");
  asked.send({ type: "greet" });
  const hello = await asked.waitFor(e => e.type === "hello", 15_000);
  assert.equal(hello.type, "hello");
  // A second greet sends nothing more.
  asked.send({ type: "greet" });
  asked.send({ type: "ping" });
  await asked.waitFor(e => e.type === "pong", 15_000);
  assert.equal(asked.events.filter(e => e.type === "hello").length, 1);
  asked.close();

  const plain = await s.live();
  await plain.waitFor(e => e.type === "hello", 15_000);
  plain.close();
});
