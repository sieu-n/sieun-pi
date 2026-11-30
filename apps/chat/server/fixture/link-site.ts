/**
 * The fixture's web site, `https://link-site.example`, which exists only inside a fixture server: its link previews (unfurl.ts) read this
 * site's pages and image with the real preview and thumbnail code and no call to the internet, so a spec reads the card a real page would
 * get. Every other host is fetched as on the live server.
 *
 * - `/wide` names `/wide.png`, 2400 x 1260 as firecrawl.dev's and Exa's images are: red and green bands beside a blue middle with a white
 *   disc, so a thumbnail cut around the center is blue with the whole disc, and a squeezed or off-center one shows red or green.
 * - `/lost-image` names `/lost.png`, which answers 404, as a site whose image is gone.
 */
import sharp from "sharp";
import { resolveAll, Unfurler } from "../unfurl.ts";

export const LINK_SITE = "https://link-site.example";
const HOST = new URL(LINK_SITE).hostname;
/** A public address, example.com's, which the fixture never connects to: the private-address check passes as for a real site. */
const ADDRESS = "93.184.216.34";

export const WIDE_IMAGE = { width: 2400, height: 1260 } as const;
let wide: Promise<Buffer> | undefined;
/** `/wide.png`, drawn once per server. */
export function wideImage(): Promise<Buffer> {
  const { width, height } = WIDE_IMAGE;
  const side = (width - height) / 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="#1d4ed8"/>` +
    `<rect width="${side}" height="${height}" fill="#dc2626"/><rect x="${width - side}" width="${side}" height="${height}" fill="#16a34a"/>` +
    `<circle cx="${width / 2}" cy="${height / 2}" r="${height * 0.4}" fill="#fff"/></svg>`;
  return (wide ??= sharp(Buffer.from(svg)).png().toBuffer());
}

const page = (title: string, image: string) =>
  `<!doctype html><html><head><title>${title}</title><meta property="og:title" content="${title}"><meta property="og:site_name" content="Link site">` +
  `<meta property="og:description" content="A page of the fixture's own web site."><meta property="og:image" content="${image}"></head><body></body></html>`;

async function answer(path: string): Promise<Response> {
  if (path === "/wide") return new Response(page("A wide image", "/wide.png"), { headers: { "content-type": "text/html; charset=utf-8" } });
  if (path === "/lost-image") return new Response(page("An image that is gone", "/lost.png"), { headers: { "content-type": "text/html; charset=utf-8" } });
  if (path === "/wide.png") return new Response(new Uint8Array(await wideImage()), { headers: { "content-type": "image/png" } });
  return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
}

/** A fixture server's link previews: this site from memory, the rest of the web as `new Unfurler()` reads it. */
export function fixtureUnfurler(): Unfurler {
  return new Unfurler(
    (url, init) => (new URL(url).hostname === HOST ? answer(new URL(url).pathname) : fetch(url, init)),
    async host => (host === HOST ? [ADDRESS] : resolveAll(host)),
  );
}
