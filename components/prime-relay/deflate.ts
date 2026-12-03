import { constants, createDeflateRaw, createInflateRaw } from "node:zlib";

/**
 * The upgrade header a client sets on `GET /v1/daemon` to get the daemon's bytes as one raw deflate stream, flushed after every chunk so each
 * event still arrives at once. The relay names the same header in its 101 answer when it compresses, and a client inflates only then, so a
 * relay from before this file sends plain bytes to a new client. Since 12-03 the Mac reaches us-metal02 only through Tailscale's hkg DERP
 * relay, and its 2,879-row full list took 256.8 s at 08:18Z against 12 to 30 s on 12-02. us-metal02's own list of 13,082 rows went from
 * 117.0 MB to 18.3 MB deflated.
 * This file imports nothing outside Node, because the relay is installed alone.
 */
export const DEFLATE_HEADER = "x-prime-deflate";

/** The relay's last stage: every chunk the daemon wrote reaches the box with the bytes before it, nothing waits in zlib for more input. */
export const deflateStream = () => createDeflateRaw({ flush: constants.Z_SYNC_FLUSH });

/**
 * The client's first stage on a tunnel whose 101 answer named DEFLATE_HEADER. A link that drops mid-stream ends it without the final block,
 * and `finishFlush` passes on what came instead of failing with "unexpected end of file", as a plain tunnel's lines end at the drop.
 */
export const inflateStream = () => createInflateRaw({ flush: constants.Z_SYNC_FLUSH, finishFlush: constants.Z_SYNC_FLUSH });
