/**
 * p466: an upload's "abort" listener leaves its signal when the request ends (web/src/lib/api/upload-request.ts `xhr`). On 12-02, while
 * the listener stayed, WebKit kept `attach`'s AbortSignal.any alive after a release reload, and with it the old page, its DOM and 29.3 MB
 * of pasted screenshots (~/work/p466-mac-memory/p466-reload-docs/report.md). Chrome frees that page, so no browser spec catches it here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { xhr } from "../../web/src/lib/api/upload-request.ts";

type End = "load" | "error" | "abort" | "timeout";

/** The XMLHttpRequest of one call, which the test ends the way a browser would: the outcome's handler, then loadend. */
class FakeRequest {
  static last: FakeRequest | undefined;
  status = 0;
  responseText = "";
  upload: { onprogress: ((e: { loaded: number; lengthComputable: boolean; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onloadend: (() => void) | null = null;
  constructor() {
    FakeRequest.last = this;
  }
  open(): void {}
  setRequestHeader(): void {}
  getResponseHeader(): string | null {
    return null;
  }
  send(): void {}
  abort(): void {
    this.end("abort");
  }
  end(how: End): void {
    if (how === "load") {
      this.status = 200;
      this.responseText = "{}";
    }
    ({ load: this.onload, error: this.onerror, abort: this.onabort, timeout: this.ontimeout })[how]?.();
    this.onloadend?.();
  }
}

/** A signal that counts the "abort" listeners on it. */
function counted(): { controller: AbortController; listeners: () => number } {
  const controller = new AbortController();
  const signal = controller.signal;
  const on = new Set<unknown>();
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean) => {
    if (type === "abort") on.add(listener);
    add(type, listener, options);
  }) as typeof signal.addEventListener;
  signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: EventListenerOptions | boolean) => {
    if (type === "abort") on.delete(listener);
    remove(type, listener, options);
  }) as typeof signal.removeEventListener;
  // A once listener leaves by itself when the signal aborts.
  add("abort", () => on.clear());
  return { controller, listeners: () => on.size };
}

const realRequest = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;

for (const how of ["load", "error", "timeout", "abort"] as const) {
  test(`an upload that ends by ${how} leaves no abort listener on its signal`, async () => {
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = FakeRequest;
    try {
      const { controller, listeners } = counted();
      const answer = xhr("POST", "/api/uploads", new Blob(["png"], { type: "image/png" }), controller.signal, () => {});
      answer.catch(() => {});
      assert.equal(listeners(), 1, "the upload listens for the signal while it runs");
      if (how === "abort") controller.abort();
      else FakeRequest.last!.end(how);
      if (how === "load") assert.equal((await answer).status, 200);
      if (how === "error") await assert.rejects(answer, TypeError);
      if (how === "abort") await assert.rejects(answer);
      assert.equal(listeners(), 0, `after ${how} and loadend the signal still holds ${listeners()} abort listener(s) of this upload`);
    } finally {
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = realRequest;
    }
  });
}
