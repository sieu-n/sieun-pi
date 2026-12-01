/**
 * Every fetch in a process that imports this module goes over HTTP/1.1. Each long-lived Node service of sieun-pi imports it as its entry's
 * first import, and so does each other file that aborts a fetch with a body. entries.test.mjs lists the services and fails on one that
 * does not.
 *
 * Node 26's bundled fetch (undici 8) uses HTTP/2 for every https origin. When a request is aborted right after undici ends its body
 * stream, undici's h2 abort calls `close()` and then `destroy()`. The RST_STREAM waits for 'finish' and never goes out, and Node removes
 * the stream while nghttp2 still holds its data provider. Http2Stream::Provider::Stream::OnRead then finds no stream and returns 0 with no
 * EOF flag, so nghttp2 packs empty DATA frames forever inside one `Http2Session::SendPendingData` call (nodejs/node#67363, undici#6187).
 * On 12-01 at 11:50:41Z this held pi-host's loop 13 min. Its RSS grew to 105.9 GB off the V8 heap until earlyoom killed it
 * (~/work/p494-pihost-froze/replay-rb.md).
 *
 * undici resolves from this folder's own node_modules, which each release installs with `npm ci` here. `install()` puts npm undici's fetch
 * on globalThis with the dispatcher, because Node's bundled fetch can read compressed bodies wrong through npm undici's dispatcher.
 */
import { Agent, install, setGlobalDispatcher } from "undici";

setGlobalDispatcher(new Agent({ allowH2: false }));
install();
