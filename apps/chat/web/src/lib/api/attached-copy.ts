/**
 * The copy of a large attached PNG or JPEG that the page draws in place of the file: the composer's thumb and the pending post draw it, and
 * the landed post draws it until the server's sized copy is decoded (sent-previews.svelte.ts). Until 12-02 they drew the file itself, and
 * the nine screenshots he sent that day, 1608 to 3092 px wide, sat decoded at full size in Chrome's image cache, 155 MB for 360 px boxes,
 * against 29 MB with this copy (test/channel/sent-image-memory.spec.ts).
 *
 * createImageBitmap decodes the file at the copy's size on the page, which in one page at one load drew a 62 px thumb 107 to 126 ms after the
 * paste at the median against 84 to 96 ms for an <img> of the file, with the same p90; a worker that sent the copy back took 124 to 137 ms
 * (~/work/p466-mac-memory/p466-sent-images/thumb-bench2.mjs).
 */
import { jpegSize } from "./shrink.ts";

/**
 * The long side of the copy: a post draws an image in at most 360 x 360 css px (MessageRow `--cap`), 720 device px on a 2x screen, and the
 * composer's thumb in 62 x 62.
 */
export const COPY_LONG_SIDE = 720;

type Size = { width: number; height: number };

/** A PNG's size from its IHDR chunk: width and height are the big-endian 32-bit numbers at bytes 16 and 20. */
async function pngSize(png: Blob): Promise<Size | undefined> {
  const header = new DataView(await png.slice(0, 24).arrayBuffer());
  return header.byteLength < 24 ? undefined : { width: header.getUint32(16), height: header.getUint32(20) };
}

/** The bytes of a JPEG read for its size, as shrink.ts reads them. */
const JPEG_HEAD = 256 * 1024;

async function storedSize(file: Blob): Promise<Size | undefined> {
  if (file.type === "image/png") return pngSize(file);
  if (file.type === "image/jpeg") return jpegSize(new DataView(await file.slice(0, JPEG_HEAD).arrayBuffer()));
  return undefined;
}

/**
 * The copy of `file` at most about COPY_LONG_SIDE on its long side, or undefined when the page draws the file: a smaller image, another
 * type, or one this engine cannot decode. A JPEG's EXIF turn applies, and the copy keeps the shape, so a turned photo may come out up to a
 * third longer than COPY_LONG_SIDE.
 */
export async function decodeCopy(file: Blob): Promise<ImageBitmap | undefined> {
  if (typeof createImageBitmap !== "function") return undefined;
  try {
    const size = await storedSize(file);
    if (!size || Math.max(size.width, size.height) <= COPY_LONG_SIDE) return undefined;
    const side = size.width >= size.height ? { resizeWidth: COPY_LONG_SIDE } : { resizeHeight: COPY_LONG_SIDE };
    return await createImageBitmap(file, { ...side, resizeQuality: "high", imageOrientation: "from-image" });
  } catch {
    return undefined;
  }
}

/** The copy as a PNG, which the pending and landed post draw as an <img>, or undefined when this engine cannot write one. */
export async function copyFile(copy: ImageBitmap): Promise<Blob | undefined> {
  try {
    const canvas = new OffscreenCanvas(copy.width, copy.height);
    canvas.getContext("2d")!.drawImage(copy, 0, 0);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return blob.type === "image/png" ? blob : undefined;
  } catch {
    return undefined;
  }
}
