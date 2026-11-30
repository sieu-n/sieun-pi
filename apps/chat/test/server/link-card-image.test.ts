/**
 * A link card's image (server/unfurl.ts, server/image-rendition.ts `thumb`): `GET /api/unfurl/image?src=` answers this server's 144 px
 * square thumbnail of the image a linked page names, fetched once and kept in `<data dir>/renditions`, and never the site's own bytes.
 * The pages are the fixture's own web site (server/fixture/link-site.ts), so nothing here calls the internet.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/link-card-image.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import sharp from "sharp";
import type { LinkPreview } from "../../web/src/lib/api/types.ts";
import { LINK_SITE, WIDE_IMAGE, wideImage } from "../../server/fixture/link-site.ts";
import { Renditions } from "../../server/image-rendition.ts";
import { LINK_THUMB_PX } from "../../server/unfurl.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
let dir: string;
/** Each image the server fetched from a site. */
const fetched: string[] = [];
before(async () => {
  s = await start();
  dir = mkdtempSync(join(tmpdir(), "apps-chat-link-image-"));
  const image = s.app.unfurl.image.bind(s.app.unfurl);
  s.app.unfurl.image = async src => {
    fetched.push(src);
    return image(src);
  };
});
after(async () => {
  await s.close();
  rmSync(dir, { recursive: true, force: true });
});

const WEBP = "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";
const preview = async (path: string) => (await s.get<{ preview: LinkPreview | null }>(`/api/unfurl?url=${encodeURIComponent(LINK_SITE + path)}`)).preview;
const kept = () => {
  try {
    return readdirSync(join(s.app.config.dataDir, "renditions")).filter(name => name.startsWith("link-") && !name.endsWith(".tmp"));
  } catch {
    return [];
  }
};
/** The color at a point of an image, as [red, green, blue]. */
const colorAt = async (bytes: Buffer, left: number, top: number) => [...(await sharp(bytes).extract({ left, top, width: 1, height: 1 }).removeAlpha().raw().toBuffer())];

test("a preview names its image on this server, which answers a 144 px square cut around the center, fetched from the site once", async () => {
  const card = await preview("/wide");
  assert.ok(card?.image, "the page names an image");
  assert.equal(card.image, `/api/unfurl/image?src=${encodeURIComponent(`${LINK_SITE}/wide.png`)}`, "the page reads the image from this server, not from the site");

  const first = await fetch(`${s.base}${card.image}`, { headers: { accept: WEBP } });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-type"), "image/webp");
  assert.match(first.headers.get("cache-control") ?? "", /immutable/);
  assert.match(first.headers.get("vary") ?? "", /accept/i);
  const small = Buffer.from(await first.arrayBuffer());
  const meta = await sharp(small).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ["webp", LINK_THUMB_PX, LINK_THUMB_PX]);
  const decoded = meta.width! * meta.height! * 4;
  const original = WIDE_IMAGE.width * WIDE_IMAGE.height * 4;
  assert.ok(decoded <= 144 * 144 * 4, `${decoded} bytes decoded for a 72 px square at 2x`);
  assert.ok(decoded * 100 < original, `${decoded} bytes decoded against the site's ${original}`);
  assert.notDeepEqual(small, await wideImage(), "never the site's own bytes");

  const [center, edge] = [await colorAt(small, 72, 72), await colorAt(small, 2, 72)];
  assert.ok(center.every(c => c > 240), `the disc in the middle of the image is in the middle of the thumbnail, got ${center}`);
  assert.ok(edge[2]! > 180 && edge[0]! < 90 && edge[1]! < 130, `the cut drops the red and green bands at the sides, as object-fit: cover does, got ${edge}`);

  assert.equal(kept().length, 1, "one thumbnail on disk");
  const second = await fetch(`${s.base}${card.image}`, { headers: { accept: WEBP } });
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), small);
  assert.deepEqual(fetched, [`${LINK_SITE}/wide.png`], "the second ask read the kept thumbnail");

  const plain = await fetch(`${s.base}${card.image}`, { headers: { accept: "image/png,image/*;q=0.8" } });
  assert.equal(plain.headers.get("content-type"), "image/png");
  const png = await sharp(Buffer.from(await plain.arrayBuffer())).metadata();
  assert.deepEqual([png.format, png.width, png.height], ["png", LINK_THUMB_PX, LINK_THUMB_PX]);
});

test("an image the server can not fetch answers 404 and keeps nothing, so the card draws none and the next view tries again", async () => {
  const card = await preview("/lost-image");
  assert.ok(card?.image, "the page names an image");
  const before = kept().length;
  fetched.length = 0;
  for (const _ of [1, 2]) {
    const res: Response = await fetch(`${s.base}${card.image}`, { headers: { accept: WEBP } });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
  assert.deepEqual(fetched, [`${LINK_SITE}/lost.png`, `${LINK_SITE}/lost.png`]);
  assert.equal(kept().length, before);

  // A page of the site is HTML, not an image.
  assert.equal((await fetch(`${s.base}/api/unfurl/image?src=${encodeURIComponent(`${LINK_SITE}/wide`)}`)).status, 404);
  assert.equal(kept().length, before);
});

test("the route fetches only a public https image: this box, the LAN, the tailnet and plain http answer 404", async () => {
  for (const src of ["http://127.0.0.1:5184/api/me", "https://127.0.0.1:5184/x.png", "https://10.0.0.5/x.png", "https://100.101.102.103/x.png", `http://${new URL(LINK_SITE).host}/wide.png`, "not a url", ""]) {
    assert.equal((await fetch(`${s.base}/api/unfurl/image?src=${encodeURIComponent(src)}`)).status, 404, src);
  }
});

test("a thumbnail never enlarges a small image, builds once for two asks at once, and bytes that are no image keep nothing", async () => {
  const renditions = new Renditions(join(dir, "renditions"));
  const tiny = await sharp({ create: { width: 100, height: 50, channels: 3, background: "#336699" } }).png().toBuffer();
  let reads = 0;
  const read = async () => {
    reads++;
    return tiny;
  };
  const [a, b] = await Promise.all([renditions.thumb("https://a.example/tiny.png", 144, true, read), renditions.thumb("https://a.example/tiny.png", 144, true, read)]);
  assert.deepEqual(a, b);
  assert.equal(reads, 1, "two cards of one link fetch its image once");
  const meta = await sharp(a!.bytes).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ["webp", 100, 50]);
  assert.deepEqual(await renditions.thumb("https://a.example/tiny.png", 144, true, async () => assert.fail("a kept thumbnail fetches nothing")), a);

  await assert.rejects(renditions.thumb("https://a.example/page.png", 144, true, async () => Buffer.from("<html>not an image</html>")));
  assert.equal(await renditions.thumb("https://a.example/gone.png", 144, true, async () => null), null);
  assert.deepEqual(readdirSync(join(dir, "renditions")).filter(name => !name.endsWith(".tmp")).length, 1);
});
