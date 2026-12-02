/**
 * A PNG as the smaller WebP the upload sends, when the encode costs less time than the smaller upload saves. On 11-19 the owner, 197 ms
 * from the box, waited 2,093 ms for one POST /api/uploads of a 1,756,844 byte PNG screenshot (3178 x 2282); Chrome's WebP at quality 0.9
 * makes that shot 235,458 bytes at 40.1 dB PSNR with its text as sharp at 2x zoom, where quality 1 (lossless) keeps 1,012,878 bytes and
 * JPEG at 0.9 keeps 473,741. The pixel size stays, so an agent reads the same shot. A browser that cannot write WebP, an image that fails
 * to decode and a WebP that is no smaller all upload the file as it is.
 *
 * A phone photo, a JPEG or a HEIC, uploads as a JPEG of at most PHOTO_LONG_SIDE on its long side (`photo`). Only that copy uploads; the
 * original stays on the phone, and its EXIF, GPS position included, is gone with the re-encode. Any other type uploads as it is.
 *
 * The encode runs in a worker (shrink.worker.ts): on 11-19 in the box Chrome the same encode on the page's thread held it for 273 to
 * 1,760 ms at a time over 5 runs, and in the worker for 32 to 108 ms.
 */
const WEBP_QUALITY = 0.9;

/**
 * The long side of a sent photo. The largest box that draws one is the Lightbox on the owner's 1512 x 945 Mac at 2x: 48 px padding leaves
 * about 754 px of height, so a 4:3 landscape photo shows at 2010 x 1508 device pixels. A post draws it at most 480 px wide, and a model reads
 * at most about 1568 px. On 12 phone photos of 0.9 to 7.3 MB (~/work/p493-phone-upload/shrink/chrome.json, 12-01) the JPEGs at 2048 were
 * 0.26 to 1.26 MB, at 1568 0.16 to 0.77 MB and at 2560 0.41 to 1.9 MB.
 */
export const PHOTO_LONG_SIDE = 2048;

/**
 * Chrome's JPEG quality for a photo. At 2048 px, 0.85 made those 12 photos 0.08 to 0.40 bytes per pixel, 22% fewer bytes than 0.9 and 20%
 * more than 0.8. Its SSIM to the original scaled by vips was 0.971 to 0.988 on 6 JPEGs (0.966 to 0.986 at 0.8, 0.976 to 0.990 at 0.9), and
 * a 1:1 crop beside the vips copy shows no difference (look-pixel6-2048-1to1.png beside chrome.json).
 * JPEG is the one type every engine's canvas writes; Safari writes no WebP.
 */
const JPEG_QUALITY = 0.85;

/** A JPEG within PHOTO_LONG_SIDE uploads as it is at up to this many bytes per pixel, the most the 12 photos took as our JPEGs. */
const KEPT_BYTES_PER_PX = 0.4;

/** The bytes of a JPEG read for its size: its EXIF and other headers come first and take at most 64 KiB each. */
const JPEG_HEAD = 256 * 1024;

/** The bytes TCP sends in its first round trip: 10 segments of 1,460 bytes (RFC 6928). A smaller file has no round trip to save. */
const FIRST_FLIGHT = 14_600;

/** What this browser's encodes cost and gave so far, as sums: pixels, the ms they took, and the PNG and WebP bytes. */
export interface Measured { px: number; ms: number; from: number; to: number }

/**
 * Whether to encode a PNG of `bytes` and `px` pixels. A sender in slow start doubles what it sends each round trip, so a file `ratio`
 * times smaller saves log2(ratio) round trips, down to the one a first flight takes: at a 200 ms round trip the 11-19 shot went up in
 * 1,455 to 1,661 ms as PNG and 1,005 to 1,008 ms as WebP, 450 to 650 ms saved where 200 * log2(7.46) is 580. The encode costs this
 * browser's measured ms per pixel, 1,064 to 1,242 ms for that shot in the box Chrome, where it lost. With no encode measured yet or no
 * round trip known, the encode runs and is the measurement.
 */
export function worthIt(png: { bytes: number; px: number }, measured: Measured | undefined, roundTripMs: number | undefined): boolean {
  if (png.bytes <= FIRST_FLIGHT) return false;
  if (!measured || roundTripMs === undefined) return true;
  const saved = roundTripMs * Math.min(Math.log2(measured.from / measured.to), Math.log2(png.bytes / FIRST_FLIGHT));
  return png.px * (measured.ms / measured.px) < saved;
}

const KEY = "chat:shrink";

function measured(): Measured | undefined {
  try {
    const { px, ms, from, to } = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Measured>;
    return [px, ms, from, to].every(n => typeof n === "number" && n > 0) ? { px: px!, ms: ms!, from: from!, to: to! } : undefined;
  } catch {
    return undefined;
  }
}

function record(one: Measured): void {
  const sum = measured();
  try {
    localStorage.setItem(KEY, JSON.stringify(sum ? { px: sum.px + one.px, ms: sum.ms + one.ms, from: sum.from + one.from, to: sum.to + one.to } : one));
  } catch {
    // A full or closed storage only means the next attach measures again.
  }
}

/** A PNG's pixel count from its IHDR chunk: width and height are the big-endian 32-bit numbers at bytes 16 and 20. */
async function pixels(png: Blob): Promise<number> {
  const header = new DataView(await png.slice(0, 24).arrayBuffer());
  return header.byteLength < 24 ? 0 : header.getUint32(16) * header.getUint32(20);
}

/** A HEIC or HEIF photo, by its type, or by its name when the browser gave it no type. */
export function isHeic(file: Blob): boolean {
  if (file.type) return file.type === "image/heic" || file.type === "image/heif";
  return file instanceof File && /\.hei[cf]$/i.test(file.name);
}

/** A JPEG's stored size from the frame header (SOF0 to SOF15) that follows its other segments, or undefined when `head` holds none. */
export function jpegSize(head: DataView): { width: number; height: number } | undefined {
  if (head.byteLength < 4 || head.getUint16(0) !== 0xffd8) return undefined;
  let at = 2;
  while (at + 9 <= head.byteLength && head.getUint8(at) === 0xff) {
    const marker = head.getUint8(at + 1);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: head.getUint16(at + 5), width: head.getUint16(at + 7) };
    at += 2 + head.getUint16(at + 2);
  }
  return undefined;
}

/** Whether a JPEG of `bytes` and `size` uploads as it is: within PHOTO_LONG_SIDE and no bigger than our own JPEG of it would be. */
export function keepsJpeg(bytes: number, size: { width: number; height: number } | undefined): boolean {
  return size !== undefined && Math.max(size.width, size.height) <= PHOTO_LONG_SIDE && bytes <= size.width * size.height * KEPT_BYTES_PER_PX;
}

/** What shrink.worker.ts is asked: the image, the type and quality to write, and the long side to fit it in, if any. */
export interface ShrinkAsk { source: Blob | ImageBitmap; type: "image/webp" | "image/jpeg"; quality: number; long?: number }
/** What shrink.worker.ts answers: the encoded image, or the step that failed. */
export type ShrinkAnswer = { kind: "done"; blob: Blob } | { kind: "failed"; at: "decode" | "encode" };

/** The encode worker, from an attach until its last answer; until 12-02 the first one stayed for the life of the page (p466). */
let worker: Worker | undefined;
const waiting = new Set<(answer: ShrinkAnswer | undefined) => void>();

/** shrink.worker.ts's answer, or undefined when the worker did not start or failed. */
function encode(ask: ShrinkAsk): Promise<ShrinkAnswer | undefined> {
  return new Promise(resolve => {
    try {
      if (!worker) {
        worker = new Worker(new URL("./shrink.worker.ts", import.meta.url), { type: "module" });
        worker.onerror = () => {
          worker = undefined;
          for (const answer of waiting) answer(undefined);
          waiting.clear();
        };
      }
      const { port1, port2 } = new MessageChannel();
      waiting.add(resolve);
      port1.onmessage = (event: MessageEvent<ShrinkAnswer>) => {
        port1.close();
        waiting.delete(resolve);
        if (!waiting.size) {
          worker?.terminate();
          worker = undefined;
        }
        resolve(event.data);
      };
      worker.postMessage({ ...ask, port: port2 }, ask.source instanceof Blob ? [port2] : [port2, ask.source]);
    } catch {
      resolve(undefined);
    }
  });
}

/**
 * HEIC decodes wait in line, each in a worker of its own that ends with it: the decoder holds every pixel of the photo (48 MB for 12 MP)
 * in its WebAssembly memory, which only the worker's end gives back, and a phone may attach several photos at once.
 */
let heicTurn: Promise<unknown> = Promise.resolve();

/** The HEIC photo upright as an ImageBitmap through heic.worker.ts, or undefined when it did not decode. */
function decodeHeic(file: Blob): Promise<ImageBitmap | undefined> {
  const turn = heicTurn.then(() => new Promise<ImageBitmap | undefined>(resolve => {
    let heic: Worker;
    try {
      heic = new Worker(new URL("./heic.worker.ts", import.meta.url), { type: "module" });
    } catch {
      return resolve(undefined);
    }
    const end = (bitmap: ImageBitmap | undefined) => {
      heic.terminate();
      resolve(bitmap);
    };
    heic.onerror = () => end(undefined);
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = (event: MessageEvent<ImageBitmap | undefined>) => {
      port1.close();
      end(event.data);
    };
    heic.postMessage({ file, port: port2 }, [port2]);
  }));
  heicTurn = turn;
  return turn;
}

type Shrunk = { blob: Blob; encodeMs?: number };

async function png(file: Blob, roundTripMs: number | undefined): Promise<Shrunk> {
  const px = await pixels(file);
  if (!worthIt({ bytes: file.size, px }, measured(), roundTripMs)) return { blob: file };
  const started = performance.now();
  const answer = await encode({ source: file, type: "image/webp", quality: WEBP_QUALITY });
  const encodeMs = Math.round(performance.now() - started);
  if (answer?.kind !== "done") return { blob: file, encodeMs };
  if (px > 0) record({ px, ms: Math.max(encodeMs, 1), from: file.size, to: answer.blob.size });
  return { blob: answer.blob.size < file.size ? answer.blob : file, encodeMs };
}

/**
 * A phone photo as a JPEG of at most PHOTO_LONG_SIDE on its long side. A JPEG `keepsJpeg` passes uploads as it is. A HEIC the engine
 * cannot decode goes through heic.worker.ts, and one nothing decodes uploads as it is, which posts as a file card.
 */
async function photo(file: Blob, heic: boolean): Promise<Shrunk> {
  if (!heic && keepsJpeg(file.size, jpegSize(new DataView(await file.slice(0, JPEG_HEAD).arrayBuffer())))) return { blob: file };
  const started = performance.now();
  const ask = { type: "image/jpeg", quality: JPEG_QUALITY, long: PHOTO_LONG_SIDE } as const;
  let answer = await encode({ ...ask, source: file });
  if (heic && answer?.kind === "failed" && answer.at === "decode") {
    const bitmap = await decodeHeic(file);
    answer = bitmap ? await encode({ ...ask, source: bitmap }) : undefined;
  }
  const encodeMs = Math.round(performance.now() - started);
  if (answer?.kind !== "done") return { blob: file, encodeMs };
  return { blob: heic || answer.blob.size < file.size ? answer.blob : file, encodeMs };
}

/**
 * The bytes to upload for `file`, and the ms the encode took when one ran: a PNG as a smaller WebP (`worthIt`), a JPEG or HEIC photo as a
 * smaller JPEG (`photo`), anything else as it is. `roundTripMs` is the page's round trip to the server, if known.
 */
export async function shrink(file: Blob, roundTripMs?: number): Promise<Shrunk> {
  if (typeof Worker === "undefined") return { blob: file };
  if (file.type === "image/png") return png(file, roundTripMs);
  const heic = isHeic(file);
  return heic || file.type === "image/jpeg" ? photo(file, heic) : { blob: file };
}
