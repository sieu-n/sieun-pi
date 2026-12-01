/**
 * The shown width and height of each attached image, by the blob: preview URL `attach` gave it, read in the page while it uploads. A sent
 * message's image box takes its shape from its ImageRef's size, which the server reads from the uploaded file, so before this a pending
 * photo drew in a 4:3 box. On 12-01 a portrait phone photo sat at 270 x 203 px on a 390 px phone for its 17 s upload and grew to 270 x 360
 * when the post landed, which moved the timeline 157 px (p493 walk item 11).
 */
import { SvelteMap } from "svelte/reactivity";

export interface ShownSize { width: number; height: number }

const sizes = new SvelteMap<string, ShownSize>();

/** The size read for `preview`, or undefined before the read ends or when the browser cannot decode it, such as a HEIC in Chrome. */
export const attachedSize = (preview: string): ShownSize | undefined => sizes.get(preview);

/**
 * Reads the size of `image` upright, as an `<img>` draws it after its EXIF orientation, and keeps it under `preview`. An image that is never
 * drawn reads its size from the file's header at load and is not decoded, so six 12 MP photos picked at once add no 48 MB bitmap each.
 */
export function measure(preview: string, image: Blob): Promise<void> {
  const url = URL.createObjectURL(image);
  const img = new Image();
  return new Promise<void>((resolve) => {
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) sizes.set(preview, { width: img.naturalWidth, height: img.naturalHeight });
      resolve();
    };
    img.onerror = () => resolve();
    img.src = url;
  }).finally(() => URL.revokeObjectURL(url));
}
