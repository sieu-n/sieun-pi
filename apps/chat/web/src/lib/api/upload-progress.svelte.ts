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
  /**
   * What to draw in place of the preview: the PNG of the copy attached-copy.ts makes of a large image, `WAITING` until it comes, or a HEIC
   * photo's JPEG, which Chrome can draw and the HEIC itself it cannot.
   */
  readonly shown?: string;
  /** What the lightbox opens in place of the preview: a HEIC photo's JPEG. */
  readonly full?: string;
  /** The copy attached-copy.ts decoded, which the thumb draws and the pending post draws until `shown` holds its PNG. */
  readonly copy?: ImageBitmap;
  /** Stops the upload for good and frees the link, as when he removes the file before the send. */
  readonly abort?: () => void;
}

const uploads = new SvelteMap<string, Upload>();

export const uploadOf = (preview: string): Upload | undefined => uploads.get(preview);

/** What the thumb and the sent message draw while the copy of a large image is made: a 1 x 1 transparent GIF, so nothing decodes the file. */
export const WAITING = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";

/** The URL to draw for `preview`: its copy, `WAITING` or a HEIC photo's JPEG, else the preview itself. */
export const shownOf = (preview: string): string => uploads.get(preview)?.shown ?? preview;

/** The URL the lightbox opens for `preview`: a HEIC photo's JPEG, else the file itself. */
export const fullOf = (preview: string): string => uploads.get(preview)?.full ?? preview;

/** The decoded copy to draw for `preview`, if attached-copy.ts made one. */
export const copyOf = (preview: string): ImageBitmap | undefined => uploads.get(preview)?.copy;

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

export function setCopy(preview: string, copy: ImageBitmap): void {
  const upload = uploads.get(preview);
  if (upload) uploads.set(preview, { ...upload, copy });
  else copy.close();
}

export function setShown(preview: string, shown: string, full?: string): void {
  const upload = uploads.get(preview);
  if (upload) uploads.set(preview, { ...upload, shown, ...(full ? { full } : {}) });
  else if (shown.startsWith("blob:") && shown !== preview) URL.revokeObjectURL(shown);
}

/** Drops a file he removed before the send or a sent one the page no longer draws, stops its upload, and frees the copies made for it. */
export function forget(preview: string): void {
  const upload = uploads.get(preview);
  uploads.delete(preview);
  upload?.abort?.();
  for (const url of new Set([upload?.shown, upload?.full])) if (url?.startsWith("blob:") && url !== preview) URL.revokeObjectURL(url);
  upload?.copy?.close();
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
