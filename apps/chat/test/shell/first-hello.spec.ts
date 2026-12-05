import { expect, test } from "@playwright/test";
import WebSocket from "ws";

/**
 * The socket hands each event to the listeners it has when the event comes. The Skills page's listener opened the socket as its module
 * loaded, while main.ts still waited on IndexedDB before the page's lists (stores.svelte.ts `Global`) listened, and the fixture's hello
 * comes 30 to 50 ms after the socket opens: in 5 of 40 loads of #/agents on 11-23 that hello came first, and the page had no sidebar, no
 * agents from it and read no panel ahead until the socket opened again. This spec hands the page a hello in the same task as the open.
 *
 * The page's own socket class does it, wrapped in the page, and not a Playwright route: a routed socket opens only after the page asks
 * the test process and the test process answers, and at box load 480 to 615 on 12-05 that round trip passed the 2 s a try may take
 * (live.svelte.ts `SHORT_TRY_LIFE_MS`) on every try, so the page never opened a socket in 9 of 14 runs.
 */
const AGENT = "ag_ai-harness-developer-environment-vp";

const firstHello = (url: string): Promise<string> => new Promise((resolve, reject) => {
  const socket = new WebSocket(url);
  socket.on("message", (data) => {
    if ((JSON.parse(String(data)) as { type: string }).type !== "hello") return;
    socket.close();
    resolve(String(data));
  });
  socket.on("error", reject);
});

test("a hello that comes the moment the socket opens fills the sidebar and reads the boards ahead", async ({ page, baseURL }) => {
  test.setTimeout(60_000);
  const hello = await firstHello(`${baseURL!.replace(/^http/, "ws")}/api/live`);
  await page.addInitScript(({ hello, board }) => {
    const Native = window.WebSocket;
    const seen = window as unknown as { boardOverSocket?: boolean };
    window.WebSocket = class extends Native {
      private pageOpen: ((this: globalThis.WebSocket, event: Event) => unknown) | null = null;
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (new URL(String(url)).pathname !== "/api/live") return;
        // The server's own hello is the one handed over at the open, so only the events after it pass.
        let first = true;
        this.addEventListener("message", (event) => {
          if (!event.isTrusted || !first) return;
          first = false;
          if (String(event.data).startsWith('{"type":"hello"')) event.stopImmediatePropagation();
        });
        super.onopen = (event) => {
          this.pageOpen?.call(this, event);
          this.dispatchEvent(new MessageEvent("message", { data: hello }));
        };
      }
      get onopen() {
        return this.pageOpen;
      }
      set onopen(listener) {
        this.pageOpen = listener;
      }
      send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
        // A board read ahead goes over the socket while one is open (kept.svelte.ts), else over HTTP.
        if (typeof data === "string" && data.includes('"type":"read"')) {
          const command = JSON.parse(data) as { path?: string };
          if (command.path?.split("?")[0] === board) seen.boardOverSocket = true;
        }
        super.send(data);
      }
    };
  }, { hello, board: `/api/agents/${AGENT}/board` });
  let boardOverHttp = false;
  page.on("request", (r) => { if (new URL(r.url()).pathname === `/api/agents/${AGENT}/board`) boardOverHttp = true; });
  await page.goto("/#/agents");
  const boardRead = () => page.evaluate(() => (window as unknown as { boardOverSocket?: boolean }).boardOverSocket === true);
  await expect.poll(async () => boardOverHttp || await boardRead(), { timeout: 20_000 }).toBe(true);
  await page.evaluate(() => { location.hash = "#/"; });
  await expect(page.getByRole("navigation", { name: "Conversations" }).locator('[data-section="solo"]')).toContainText("relay protocol");
});
