/**
 * The watchers of a list (web/src/lib/api/indexed-list.svelte.ts `RowWatcher`) hear of each row that came, left or changed, in the order
 * `Burst.changes` gives, so an index of the rows such as the page's away threads or each agent's jobs keeps itself by the rows that
 * changed, with no pass over the list. Until 12-02 each such index was a `$derived` that walked every job at each change: a page of live
 * :5184 that nobody touched walked its 5,604 jobs 37 times a minute for its away threads alone (~/work/p466-mac-memory/webkit/left.md).
 *
 * The list's module uses Svelte runes, so the test compiles it with the web's own Svelte compiler first.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/indexed-list.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Burst } from "../../web/src/lib/api/list-burst.ts";

/** indexed-list.svelte.ts's `IndexedList` and `RowWatcher`, which the server's tsc does not read, since it knows no runes. */
interface RowWatcher<T> { reset(rows: readonly T[]): void; change(before: T | undefined, after: T | undefined): void }
interface List<T extends { id: string }> {
  readonly rows: T[];
  readonly byId: ReadonlyMap<string, T>;
  set(list: T[]): void;
  apply(burst: Burst<T>): void;
  swap(row: T, next: T): void;
}
type ListClass = new <T extends { id: string }>(...watchers: RowWatcher<T>[]) => List<T>;
type Compile = { compileModule(source: string, options: { filename: string; generate: "client" }): { js: { code: string } } };

type Row = { id: string; v: number };
type Heard = ["reset", string[]] | ["change", string | undefined, string | undefined];

// Run from apps/chat, as its tests are, here or under scripts/spec-clean.mjs, whose test folder holds no node_modules.
const svelte = join(process.cwd(), "web/node_modules/svelte/src");
const folder = mkdtempSync(join(tmpdir(), "indexed-list-"));
after(() => rmSync(folder, { recursive: true, force: true }));

async function load(): Promise<ListClass> {
  const { compileModule } = (await import(pathToFileURL(join(svelte, "compiler/index.js")).href)) as Compile;
  // Under spec-clean the list's path is the release's, and the source of a file it swaps sits where SPEC_CLEAN_OVERLAY names.
  const swapped = (JSON.parse(process.env.SPEC_CLEAN_OVERLAY ?? "{}") as Record<string, string>)["web/src/lib/api/indexed-list.svelte.ts"];
  const source = stripTypeScriptTypes(readFileSync(swapped ?? fileURLToPath(import.meta.resolve("../../web/src/lib/api/indexed-list.svelte.ts")), "utf8"));
  const client = pathToFileURL(join(svelte, "internal/client/index.js")).href;
  const code = compileModule(source, { filename: "indexed-list.svelte.js", generate: "client" }).js.code.replace("'svelte/internal/client'", JSON.stringify(client));
  const file = join(folder, "indexed-list.svelte.mjs");
  writeFileSync(file, code);
  return ((await import(pathToFileURL(file).href)) as { IndexedList: ListClass }).IndexedList;
}

const row = (id: string, v = 0): Row => ({ id, v });
/** What a watcher heard, by ids, with a check that the rows are set before it hears. */
function listener(list: () => List<Row>): { heard: Heard[]; watcher: RowWatcher<Row> } {
  const heard: Heard[] = [];
  return {
    heard,
    watcher: {
      reset(rows) {
        assert.equal(rows, list().rows, "reset gets the rows the list holds");
        heard.push(["reset", rows.map(r => r.id)]);
      },
      change(before, next) {
        if (next) assert.equal(list().byId.get(next.id), next, "the list holds the changed row when its watcher hears of it");
        heard.push(["change", before && `${before.id}@${before.v}`, next && `${next.id}@${next.v}`]);
      },
    },
  };
}

test("each watcher hears reset on set, one change per row that came, left or changed on apply and swap, and nothing of an untouched row", async () => {
  const IndexedList = await load();
  let list!: List<Row>;
  const a = listener(() => list);
  const b = listener(() => list);
  list = new IndexedList<Row>(a.watcher, b.watcher);

  list.set([row("x"), row("y"), row("z")]);
  assert.deepEqual(a.heard, [["reset", ["x", "y", "z"]]]);

  const burst = new Burst<Row>("first");
  burst.put(row("n1", 1), list.byId);
  burst.put(row("y", 1), list.byId);
  burst.remove("z");
  burst.put(row("n2", 1), list.byId);
  // x left and came back in the burst: it moves to the front, so a watcher hears it leave and come as a new row.
  burst.remove("x");
  burst.put(row("x", 2), list.byId);
  burst.remove("never-held");
  list.apply(burst);
  assert.deepEqual(list.rows.map(r => r.id), ["x", "n2", "n1", "y"]);
  assert.deepEqual(a.heard.slice(1), [
    ["change", "z@0", undefined],
    ["change", "x@0", undefined],
    ["change", "y@0", "y@1"],
    ["change", undefined, "n1@1"],
    ["change", undefined, "n2@1"],
    ["change", undefined, "x@2"],
  ]);

  const held = list.byId.get("y")!;
  list.swap(held, row("y", 3));
  assert.deepEqual(a.heard.at(-1), ["change", "y@1", "y@3"]);
  assert.deepEqual(b.heard, a.heard, "every watcher hears the same");

  // A build with nothing in its burst tells nothing; a list with no watchers reads no changes.
  const quiet = a.heard.length;
  list.apply(new Burst<Row>("first"));
  assert.equal(a.heard.length, quiet);
  const bare = new IndexedList<Row>();
  bare.set([row("x")]);
  const add = new Burst<Row>("last");
  add.put(row("w"), bare.byId);
  bare.apply(add);
  assert.deepEqual(bare.rows.map(r => r.id), ["x", "w"]);
});
