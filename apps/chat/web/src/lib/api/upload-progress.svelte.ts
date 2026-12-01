/**
 * Where each attached file's upload stands, by the blob: preview URL `attach` gave it. The composer's thumb and the sent message read the same
 * entry, since a send's image keeps that preview as its url until the server's ref lands (stores.svelte.ts `withPreviews`). On the owner's
 * phone link, about 0.35 MB/s up at a 230 ms round trip on 12-01, a 6 MB photo took about 17 s to upload and showed nothing until then.
 */
import { SvelteMap } from "svelte/reactivity";

/**
 * `preparing` runs from the pick until the bytes start (`attach`): shrink.ts making the JPEG, which for a HEIC photo took 7.9 to 11.8 s
 * in the walk of 12-01 (~/work/p493-phone-upload/walk/after.md, item 6).
 */
export type UploadState =
  | { kind: "preparing" }
  | { kind: "sending"; sent: number; total: number }
  | { kind: "failed"; error: string }
  | { kind: "done" };

export interface Upload {
  readonly state: UploadState;
  /** Starts the upload again (`Attached.ref`), which a failed one needs and a running or finished one ignores. */
  readonly retry: () => void;
  /** What to draw in place of the preview: a HEIC photo's JPEG, which Chrome can draw and the HEIC itself it cannot. */
  readonly shown?: string;
  /** Stops the upload for good and frees the link, as when he removes the file before the send. */
  readonly abort?: () => void;
}

const uploads = new SvelteMap<string, Upload>();

export const uploadOf = (preview: string): Upload | undefined => uploads.get(preview);

/** The URL to draw for `preview`: its JPEG for a HEIC photo, else the preview itself. */
export const shownOf = (preview: string): string => uploads.get(preview)?.shown ?? preview;

/** The share of the upload sent, 0 to 100, while it runs. */
export const percentOf = (state: UploadState): number =>
  state.kind === "sending" ? (state.total > 0 ? Math.min(100, Math.round((state.sent / state.total) * 100)) : 0) : state.kind === "done" ? 100 : 0;

export function track(preview: string, retry: () => void, abort?: () => void): void {
  uploads.set(preview, { state: { kind: "preparing" }, retry, ...(abort ? { abort } : {}) });
}

export function setUpload(preview: string, state: UploadState): void {
  const upload = uploads.get(preview);
  if (upload) uploads.set(preview, { ...upload, state });
}

export function setShown(preview: string, shown: string): void {
  const upload = uploads.get(preview);
  if (upload) uploads.set(preview, { ...upload, shown });
}

/** Drops a file he removed before the send, stops its upload, and frees the JPEG made for it. */
export function forget(preview: string): void {
  const upload = uploads.get(preview);
  uploads.delete(preview);
  upload?.abort?.();
  if (upload?.shown) URL.revokeObjectURL(upload.shown);
}

/** An upload stopped because the page lost its link to the chat server; it goes again once the link is back (client.ts `attach`). */
export class LinkLost extends Error {
  constructor() {
    super("No connection to the chat server");
    this.name = "LinkLost";
  }
}

/** The live socket's state as live.svelte.ts keeps it, read once that module has loaded. */
let socket: { readonly connected: boolean; readonly opens: number } | undefined;
const losers = new Set<() => void>();
const lose = () => {
  for (const lost of [...losers]) lost();
};

/**
 * Whether the page has lost its link: the browser says it is offline, or the live socket, once opened, has been down `RIDE_OUT_MS`, the
 * moment the page shows Offline, about 18.5 s after a link stops its bytes (2 s quiet, 1.5 s for the pong, then `RIDE_OUT_MS`, which covers a
 * release restart's p99 of 9.4 s). Upload progress cannot tell a lost link from a slow one, since the socket buffers take most of the bytes at
 * once: through the walk's 0.35 MB/s link a healthy 6 MB upload had no progress event for its last 15.8 s in Chromium and 11.8 s in
 * WebKit, and a 1 MB one at 0.05 MB/s for 21.1 s (~/work/p493-phone-upload/fixG/measure.json, 12-01).
 */
export const linkDown = (): boolean => (typeof navigator !== "undefined" && !navigator.onLine) || (!!socket && socket.opens > 0 && !socket.connected);

/** Calls `lost` each time the page loses its link (`linkDown`), until the returned function is called. */
export function whenLinkLost(lost: () => void): () => void {
  watchLink();
  losers.add(lost);
  return () => losers.delete(lost);
}

let watching = false;
function watchLink(): void {
  if (watching || typeof window === "undefined") return;
  watching = true;
  addEventListener("offline", lose);
  // live.svelte.ts imports client.ts, which imports this file, so the socket is read after every module has loaded.
  void import("./live.svelte.ts").then(({ live }) => {
    socket = live;
    $effect.root(() => {
      $effect(() => {
        if (!live.connected && live.opens > 0) lose();
      });
    });
  });
}
