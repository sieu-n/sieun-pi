/**
 * A write of the host routes renders only the thread rows that changed (server/kept-json.ts `sameItems`). On 11-29 each thread list read
 * that touched one thread rendered all 5,300 rows of each list again, 2.5 MB a second of strings on the live server.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/kept-json-same-items.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ChatDb, type Stmt } from "../../server/chat-db.ts";
import { CACHE_KIND, HOST_ROUTES_KIND, KeptJson, type SplitKind } from "../../server/kept-json.ts";

function kept(kind: SplitKind, file = join(mkdtempSync(join(tmpdir(), "kept-same-")), "chat.sqlite")) {
  const chat = new ChatDb(file, { offThread: false });
  for (const step of kind.migrations) chat.db.exec(step);
  const writes: Stmt[][] = [];
  const write = chat.write.bind(chat);
  chat.write = (stmts, label) => {
    writes.push([...stmts]);
    return write(stmts, label);
  };
  return { chat, file, kept: new KeptJson(chat, kind), writes };
}

let renders = 0;
/** A thread row that counts each time JSON renders it. */
const row = (id: string, updatedAt: number) => Object.defineProperty({ id, name: id, updatedAt, archived: false, box: "metal" }, "toJSON", {
  enumerable: false,
  value(this: Record<string, unknown>) {
    renders += 1;
    return { ...this };
  },
});
const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

test("a write of the host routes renders a row once, writes what changed, and reads back as written", async () => {
  const { chat, file, kept: store, writes } = kept(HOST_ROUTES_KIND);
  const rows = Array.from({ length: 200 }, (_, i) => row(`t${i}`, 1000 - i));
  const routes = { v: 1, threads: Object.fromEntries(rows.map(r => [r.id, "metal"])), rows: { metal: { live: rows } } };
  await store.write("host-routes.json", routes);
  assert.equal(writes.at(-1)!.filter(s => s.sql.includes("_parts")).length, 400, "the first write holds every route and row");
  const expected = () => `${JSON.stringify(plain(routes))}\n`;
  assert.equal(HOST_ROUTES_KIND.dump(chat.db, "host-routes.json"), expected());

  // One thread changed: the list read made a new row for it and moved it to the front, and added a thread.
  renders = 0;
  const changed = row("t7", 2000);
  const added = row("t200", 1999);
  routes.rows.metal.live = [changed, added, ...rows.filter(r => r.id !== "t7")];
  routes.threads.t200 = "mac";
  await store.write("host-routes.json", routes);
  assert.equal(renders, 2, "only the changed row and the new row are rendered");
  const stmts = writes.at(-1)!;
  assert.deepEqual(stmts.filter(s => s.sql.includes("_parts")).map(s => s.params![2]).sort(), ["t200", "t200", "t7"], "three rows are written: the route and the row of the new thread, and the changed row");
  assert.equal(stmts.filter(s => s.sql.includes("_orders")).length, 2, "both groups' order changed");
  assert.equal(HOST_ROUTES_KIND.dump(chat.db, "host-routes.json"), expected());
  assert.equal(store.text("host-routes.json"), expected(), "the rows in memory render the same file");

  // The same value again writes nothing and renders nothing.
  renders = 0;
  const before = writes.length;
  await store.write("host-routes.json", routes);
  assert.deepEqual([renders, writes.length], [0, before]);

  // A thread left: its row and its route are deleted, in the DB and in memory.
  routes.rows.metal.live = routes.rows.metal.live.filter(r => r.id !== "t3");
  delete routes.threads.t3;
  await store.write("host-routes.json", routes);
  assert.deepEqual(writes.at(-1)!.filter(s => s.sql.startsWith("DELETE")).map(s => s.params![2]), ["t3", "t3"]);
  assert.equal(HOST_ROUTES_KIND.dump(chat.db, "host-routes.json"), expected());
  assert.equal(store.text("host-routes.json"), expected());
  assert.equal(JSON.stringify(store.read("host-routes.json")), JSON.stringify(plain(routes)));

  // The next server reads the same routes from the rows.
  await chat.close();
  const next = new ChatDb(file, { offThread: false });
  assert.equal(JSON.stringify(new KeptJson(next, HOST_ROUTES_KIND).read("host-routes.json")), JSON.stringify(plain(routes)));
  await next.close();
});

test("a kind whose items change in place renders each one at every write", async () => {
  const { chat, kept: store } = kept(CACHE_KIND);
  const threads = [{ id: "t1", name: "one" }, { id: "t2", name: "two" }];
  await store.write("cache/threads.json", { threads, trees: [] });
  threads[0]!.name = "renamed";
  await store.write("cache/threads.json", { threads, trees: [] });
  assert.equal((store.read("cache/threads.json") as { threads: { name: string }[] }).threads[0]!.name, "renamed");
  assert.equal(CACHE_KIND.dump(chat.db, "cache/threads.json"), `${JSON.stringify({ threads, trees: [] }, null, 1)}\n`);
  await chat.close();
});
