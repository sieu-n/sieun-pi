/**
 * Where each attached file's upload stands, by the blob: preview URL `attach` gave it. The composer's thumb and the sent message read the same
 * entry, since a send's image keeps that preview as its url until the server's ref lands (stores.svelte.ts `withPreviews`). On the owner's
 * phone link, about 0.35 MB/s up at a 230 ms round trip on 12-01, a 6 MB photo took about 17 s to upload and showed nothing until then.
 */
import { SvelteMap } from "svelte/reactivity";

export type UploadState =
  | { kind: "sending"; sent: number; total: number }
  | { kind: "failed"; error: string }
  | { kind: "done" };

export interface Upload {
  readonly state: UploadState;
  /** Starts the upload again (`Attached.ref`), which a failed one needs and a running or finished one ignores. */
  readonly retry: () => void;
  /** What to draw in place of the preview: a HEIC photo's JPEG, which Chrome can draw and the HEIC itself it cannot. */
  readonly shown?: string;
}

const uploads = new SvelteMap<string, Upload>();

export const uploadOf = (preview: string): Upload | undefined => uploads.get(preview);

/** The URL to draw for `preview`: its JPEG for a HEIC photo, else the preview itself. */
export const shownOf = (preview: string): string => uploads.get(preview)?.shown ?? preview;

/** The share of the upload sent, 0 to 100, while it runs. */
export const percentOf = (state: UploadState): number =>
  state.kind === "sending" ? (state.total > 0 ? Math.min(100, Math.round((state.sent / state.total) * 100)) : 0) : state.kind === "done" ? 100 : 0;

export function track(preview: string, retry: () => void, total: number): void {
  uploads.set(preview, { state: { kind: "sending", sent: 0, total }, retry });
}

export function setUpload(preview: string, state: UploadState): void {
  const upload = uploads.get(preview);
  if (upload) uploads.set(preview, { ...upload, state });
}

export function setShown(preview: string, shown: string): void {
  const upload = uploads.get(preview);
  if (upload) uploads.set(preview, { ...upload, shown });
}

/** Drops a file he removed before the send, and the JPEG made for it. */
export function forget(preview: string): void {
  const shown = uploads.get(preview)?.shown;
  if (shown) URL.revokeObjectURL(shown);
  uploads.delete(preview);
}
