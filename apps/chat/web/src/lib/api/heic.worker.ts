/**
 * Decodes a HEIC or HEIF photo with libheif's WebAssembly build, for an engine that cannot (Chrome and Firefox; Safari decodes it itself),
 * and answers on the port the request brought: the photo upright as an ImageBitmap, or nothing when it did not decode. shrink.ts starts
 * this worker only for such a photo, so the 2 MB decoder loads on that path alone, and ends it after one photo to give back its memory.
 */
import libheif from "libheif-js/libheif-wasm/libheif-bundle.mjs";

addEventListener("message", (event: MessageEvent<{ file: Blob; port: MessagePort }>) => {
  const { file, port } = event.data;
  void (async () => {
    const lib = await libheif();
    const [image] = new lib.HeifDecoder().decode(new Uint8Array(await file.arrayBuffer()));
    if (!image) throw new Error("no image in the file");
    const pixels = new ImageData(image.get_width(), image.get_height());
    await new Promise<void>((done, fail) => image.display(pixels, shown => (shown ? done() : fail(new Error("libheif drew nothing")))));
    return createImageBitmap(pixels);
  })().then(bitmap => port.postMessage(bitmap, [bitmap]), () => port.postMessage(undefined));
});
