/**
 * The preview each image of the owner's own send keeps drawing after the post lands, by the url the server gave the image, until the page
 * holds the server's sized copy decoded; then the post draws that copy and the preview's object URL is revoked. The preview is the file he
 * attached at full size: on 12-02 nine screenshots he sent drew from theirs for the life of the page, 148.8 MB of pixels at full size in
 * 360 px boxes, where their sized copies are 2.9 MB (test/channel/sent-image-memory.spec.ts).
 */
import { SvelteMap } from "svelte/reactivity";
import { forget } from "./upload-progress.svelte.ts";
import { decodedAlready } from "../held-images.ts";

const previews = new SvelteMap<string, string>();
const loading = new Set<string>();

/** Draws the landed image `url` from `preview` until its sized copy is decoded (`previewOf`). */
export function keepPreview(url: string, preview: string): void {
  previews.set(url, preview);
}

/** Frees a preview nothing draws any more: its object URL and its upload's entry. */
export function dropPreview(preview: string): void {
  forget(preview);
  if (preview.startsWith("blob:")) URL.revokeObjectURL(preview);
}

/**
 * The preview to draw for the landed image `url`, or undefined once the post draws the server's copy. The first call with the `sized` copy
 * the post draws loads and decodes it, so the swap shows the same picture with no empty frame, and the preview goes; held-images.ts then
 * draws that copy at once. An image the server has no sized copy of, such as a work thread's /api/images, keeps its preview, so the page
 * never fetches back the file it just uploaded (fed240fe8).
 */
export function previewOf(url: string, sized: { src: string; srcset: string } | null): string | undefined {
  const preview = previews.get(url);
  if (!preview || !sized || loading.has(url)) return preview;
  loading.add(url);
  const copy = new Image();
  copy.srcset = sized.srcset;
  copy.src = sized.src;
  copy.decode().then(() => {
    decodedAlready(sized.src);
    previews.delete(url);
    dropPreview(preview);
  }, () => undefined).finally(() => loading.delete(url));
  return preview;
}
