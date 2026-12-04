import { expect, test } from "@playwright/test";

/**
 * A page load mounts from its kept pages without waiting for the kept hello lists, which only name what the socket's first open holds
 * (stores.svelte.ts `restorePages`). Those lists are every job and conversation: 10.1 MB of JSON on live on 12-04, about 1 MB more each
 * day, and read with the pages they held the mount until that read ended; his Mac app's loads spent 239 to 292 ms between main.ts's first
 * line and its kept pages on 12-03 and 12-05. The socket still waits for the lists, so its first hello is a partial one.
 *
 * The test holds the lists' IndexedDB read 2.5 s past its end and checks that the mount came first.
 */
type Hello = { type: "hello"; partial?: { jobs?: number[]; conversations?: number[] } };

test("a load mounts before the kept hello lists are read, and its socket still names them", async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => {
    const getAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (this: IDBObjectStore, query?: IDBValidKey | IDBKeyRange | null, count?: number) {
      const request = getAll.call(this, query, count);
      if (query instanceof IDBKeyRange && Array.isArray(query.lower) && query.lower[0] === "hello-bucket") {
        const tx = this.transaction;
        let handler: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
        Object.defineProperty(tx, "oncomplete", { configurable: true, get: () => handler, set: (next: typeof handler) => void (handler = next) });
        tx.addEventListener("complete", event => setTimeout(() => {
          (window as unknown as { listsReadAt?: number }).listsReadAt ??= performance.now();
          handler?.call(tx, event);
        }, 2_500));
      }
      return request;
    };
  });
  const hellos: Hello[] = [];
  await page.routeWebSocket(/\/api\/live/, ws => {
    const server = ws.connectToServer();
    let first = true;
    ws.onMessage(message => server.send(message));
    server.onMessage(message => {
      const text = String(message);
      if (first && text.startsWith('{"type":"hello"')) {
        first = false;
        hellos.push(JSON.parse(text) as Hello);
      }
      ws.send(text);
    });
  });

  await page.goto("/#/c/ch_general");
  await expect.poll(() => hellos.length, { timeout: 30_000 }).toBeGreaterThan(0);
  // The hello's lists go to IndexedDB in idle slices after it (hello-keep.ts); the load below names them once all 512 buckets are there.
  await expect.poll(() => page.evaluate(() => new Promise<number>(resolve => {
    const opened = indexedDB.open("chat.pages");
    opened.onerror = () => resolve(0);
    opened.onsuccess = () => {
      const read = opened.result.transaction("pages").objectStore("pages").count(IDBKeyRange.bound(["hello-bucket"], ["hello-bucket", []]));
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => resolve(0);
    };
  })), { timeout: 45_000 }).toBeGreaterThanOrEqual(512);

  const before = hellos.length;
  await page.reload();
  await page.waitForFunction(() => performance.getEntriesByName("main:mount").length > 0, null, { timeout: 30_000 });
  const at = await page.evaluate(() => ({
    mount: performance.getEntriesByName("main:mount")[0]!.startTime,
    lists: (window as unknown as { listsReadAt?: number }).listsReadAt,
  }));
  expect(at.lists === undefined || at.mount < at.lists, `mount at ${Math.round(at.mount)} ms, lists read at ${Math.round(at.lists ?? -1)} ms`).toBe(true);

  await expect.poll(() => hellos.length, { timeout: 30_000 }).toBeGreaterThan(before);
  expect(hellos[before]!.partial?.conversations, "the load's first hello is a partial one, from the lists IndexedDB kept").toBeDefined();
});
