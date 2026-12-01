import { expect, test, type Page, type WebSocket } from "@playwright/test";

/**
 * A page load names the hello lists the last load kept in IndexedDB (stores.svelte.ts `restoreLists`), so its hello carries only the buckets
 * that changed. On 11-24 every load of live :5184 got the whole hello, 1.8 MB of JSON and 196 KB on the wire, 1.09 MB of it the 1,925 jobs,
 * because the lists the last hello brought lived in the page's memory only and a release reloads the page.
 */
const AGENT = "ag_vent";

type Hello = { type: "hello"; jobs: unknown[]; conversations: unknown[]; partial?: Record<string, number[]> };

/**
 * The next socket's hello, and the jobs of the whole lists it brings: the hello's own, or, after a first cut (`rest`, a page with no kept
 * lists), those of the `lists` answer and its parts that the page asks for once its calls are done (server/hello-lists.ts `firstCut`).
 */
const nextHello = (page: Page): Promise<{ url: string; hello: Hello; jobs: Promise<number> }> => new Promise(resolve => {
  const take = (socket: WebSocket) => {
    if (!socket.url().includes("/api/live")) return;
    let whole!: (jobs: number) => void;
    const jobs = new Promise<number>(done => (whole = done));
    let rest: { jobs: number; left: number } | undefined;
    socket.on("framereceived", frame => {
      const event = JSON.parse(String(frame.payload)) as { type: string; jobs?: unknown[]; parts?: number; rest?: boolean };
      if (event.type === "hello") {
        page.off("websocket", take);
        resolve({ url: socket.url(), hello: event as Hello, jobs });
        if (!event.rest) whole(event.jobs!.length + (event.parts ? Number.NaN : 0));
      } else if (event.type === "lists") rest = { jobs: event.jobs!.length, left: event.parts ?? 0 };
      else if (event.type === "list_part" && rest) {
        rest.jobs += event.jobs!.length;
        rest.left -= 1;
      } else return;
      if (rest && rest.left === 0) whole(rest.jobs);
    });
  };
  page.on("websocket", take);
});

/**
 * The jobs the page keeps in IndexedDB, one record per bucket under cache `hello-bucket` and key `jobs/<bucket>` (hello-keep.ts), or 0 until
 * all 256 job buckets are there, since a page load uses the kept lists only when every bucket is.
 */
const keptLists = (page: Page): Promise<number> => page.evaluate(() => new Promise<number>(resolve => {
  const open = indexedDB.open("chat.pages");
  open.onsuccess = () => {
    const range = IDBKeyRange.bound(["hello-bucket", "jobs/"], ["hello-bucket", "jobs/\uffff"]);
    const get = open.result.transaction("pages").objectStore("pages").getAll(range);
    get.onsuccess = () => {
      const buckets = get.result as { value: { items: unknown[] } }[];
      resolve(buckets.length === 256 ? buckets.reduce((sum, bucket) => sum + bucket.value.items.length, 0) : 0);
    };
    get.onerror = () => resolve(0);
  };
  open.onerror = () => resolve(0);
}));

test("a reload's hello carries only the buckets that changed, and the page still counts every job", async ({ page, request }) => {
  const first = nextHello(page);
  await page.goto("/#/agents");
  const cold = await first;
  expect(new URL(cold.url).searchParams.has("jobs")).toBe(false);
  expect(cold.hello.partial).toBeUndefined();
  await expect.poll(async () => keptLists(page)).toBe(await cold.jobs);

  const second = nextHello(page);
  await page.reload();
  const warm = await second;
  expect(new URL(warm.url).searchParams.get("jobs")).toMatch(/^[0-9a-f]{2048}$/);
  expect(warm.hello.partial).toBeDefined();
  expect(warm.hello.jobs.length).toBeLessThan(cold.hello.jobs.length);

  const jobs = (await (await request.get(`/api/jobs?agent=${AGENT}`)).json()) as unknown[];
  expect(jobs.length).toBeGreaterThan(0);
  await expect(page.getByRole("main")).toContainText(`${jobs.length} ${jobs.length === 1 ? "job" : "jobs"}`);
});
