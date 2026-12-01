/**
 * Encodes an image off the page's main thread (shrink.ts) and answers on the port the request brought. The source is a file, decoded upright
 * by its EXIF orientation, or an ImageBitmap heic.worker.ts decoded. With `long` the image is drawn at most that many pixels on its long
 * side. The answer is the encoded Blob, or where it failed: a decode the engine cannot do (a HEIC outside Safari) or an encode to a type the
 * engine cannot write. The re-encode drops the file's EXIF, its GPS position included.
 */
import type { ShrinkAnswer, ShrinkAsk } from "./shrink.ts";

const answer = (port: MessagePort, value: ShrinkAnswer) => port.postMessage(value);

addEventListener("message", (event: MessageEvent<ShrinkAsk & { port: MessagePort }>) => {
  const { source, type, quality, long, port } = event.data;
  void (async () => {
    let bitmap: ImageBitmap;
    try {
      bitmap = source instanceof Blob ? await createImageBitmap(source, { imageOrientation: "from-image" }) : source;
    } catch {
      return answer(port, { kind: "failed", at: "decode" });
    }
    const scale = long === undefined ? 1 : Math.min(1, long / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    // An engine with no OffscreenCanvas in a worker throws here, and its file uploads as it is.
    const blob = await (async () => {
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d")!;
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, width, height);
      return canvas.convertToBlob({ type, quality });
    })().catch(() => undefined).finally(() => bitmap.close());
    answer(port, blob?.type === type ? { kind: "done", blob } : { kind: "failed", at: "encode" });
  })();
});
