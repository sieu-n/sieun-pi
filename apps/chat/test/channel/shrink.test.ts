import { test } from "node:test";
import assert from "node:assert/strict";
import { isHeic, jpegSize, keepsJpeg, PHOTO_LONG_SIDE, worthIt } from "../../web/src/lib/api/shrink.ts";

const shot = { bytes: 1_756_844, px: 3178 * 2282 };
const ratio = { from: 1_756_844, to: 235_458 };

test("the first PNG of a browser is encoded, since nothing is measured yet", () => {
  assert.equal(worthIt(shot, undefined, 200), true);
  assert.equal(worthIt(shot, { px: shot.px, ms: 1100, ...ratio }, undefined), true);
});

test("a PNG that fits TCP's first flight is never encoded", () => {
  assert.equal(worthIt({ bytes: 14_600, px: 100 * 100 }, undefined, 200), false);
});

test("the encode runs only when it costs less than the round trips the smaller file saves", () => {
  const box = { px: shot.px, ms: 1100, ...ratio };
  assert.equal(worthIt(shot, box, 200), false, "1,100 ms of encode against 580 ms saved at a 200 ms round trip");
  assert.equal(worthIt(shot, box, 600), true, "1,100 ms of encode against 1,740 ms saved at a 600 ms round trip");
  assert.equal(worthIt(shot, { ...box, ms: 400 }, 200), true, "400 ms of encode against 580 ms saved");
  assert.equal(worthIt(shot, { ...box, ms: 400 }, 5), false, "next to the box nothing is saved");
});

test("an encode that made files no smaller saves nothing", () => {
  assert.equal(worthIt(shot, { px: shot.px, ms: 10, from: 1000, to: 1000 }, 200), false);
});

/** A JPEG's first bytes: SOI, an APP1 segment of `app1` bytes (EXIF), then a baseline frame header of `width` x `height`. */
function jpegHead(width: number, height: number, app1 = 1000): DataView {
  const bytes = new Uint8Array(4 + 2 + app1 + 11);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0xffd8);
  view.setUint16(2, 0xffe1);
  view.setUint16(4, app1 + 2);
  const sof = 6 + app1;
  view.setUint16(sof, 0xffc0);
  view.setUint16(sof + 2, 17);
  view.setUint8(sof + 4, 8);
  view.setUint16(sof + 5, height);
  view.setUint16(sof + 7, width);
  return view;
}

test("a JPEG's size is read from its frame header past its EXIF", () => {
  assert.deepEqual(jpegSize(jpegHead(4032, 3024)), { width: 4032, height: 3024 });
  assert.deepEqual(jpegSize(jpegHead(1600, 1200, 60_000)), { width: 1600, height: 1200 });
  assert.equal(jpegSize(new DataView(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0]).buffer)), undefined, "a PNG is no JPEG");
  assert.equal(jpegSize(new DataView(jpegHead(4032, 3024, 60_000).buffer, 0, 30_000)), undefined, "a head cut before the frame header");
});

test("a phone photo over 2048 px long shrinks, and one within it uploads as it is unless it is far bigger than our JPEG", () => {
  assert.equal(PHOTO_LONG_SIDE, 2048);
  assert.equal(keepsJpeg(6_848_633, { width: 4080, height: 3072 }), false, "the 6.8 MB Pixel 6 photo");
  assert.equal(keepsJpeg(200_000, { width: 4080, height: 3072 }), false, "few bytes, but more pixels than a model or the Lightbox use");
  assert.equal(keepsJpeg(250_000, { width: 1600, height: 1200 }), true, "a photo a messenger already made small");
  assert.equal(keepsJpeg(2048 * 1536 * 0.4, { width: 2048, height: 1536 }), true);
  assert.equal(keepsJpeg(2_500_000, { width: 2048, height: 1536 }), false, "0.79 bytes per pixel, about four times our JPEG of it");
  assert.equal(keepsJpeg(250_000, undefined), false, "no frame header read, so the worker decides");
});

test("a HEIC is known by its type, or by its name when the browser gave none", () => {
  assert.equal(isHeic(new Blob([], { type: "image/heic" })), true);
  assert.equal(isHeic(new Blob([], { type: "image/heif" })), true);
  assert.equal(isHeic(new File([], "IMG_0001.HEIC")), true);
  assert.equal(isHeic(new File([], "photo.heif")), true);
  assert.equal(isHeic(new File([], "IMG_0001.HEIC", { type: "image/jpeg" })), false, "the type wins over the name");
  assert.equal(isHeic(new File([], "IMG_0001.jpg")), false);
  assert.equal(isHeic(new Blob([])), false);
});
