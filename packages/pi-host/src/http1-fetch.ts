/**
 * Every fetch in pi-host goes over HTTP/1.1. main.ts imports this module first.
 *
 * Node 26's bundled fetch (undici 8) uses HTTP/2 for every https origin. When a request is aborted right after undici ends its body
 * stream, undici's h2 abort calls `close()` and then `destroy()`. The RST_STREAM waits for 'finish' and never goes out, and Node removes
 * the stream while nghttp2 still holds its data provider. Http2Stream::Provider::Stream::OnRead then finds no stream and returns 0 with no
 * EOF flag, so nghttp2 packs empty DATA frames forever inside one `Http2Session::SendPendingData` call (nodejs/node#67363, undici#6187).
 * On 12-01 at 11:50:41Z this held pi-host's loop 13 min. Its RSS grew to 105.9 GB off the V8 heap until earlyoom killed it. A blind run's
 * DM abort had stopped a root's model call 77 ms after it started. A scratch pi-host on release-df6aa8b froze the same way at 17:28:55Z
 * and 18:18:39Z. gdb showed the main thread in FindStream < OnRead < nghttp2_session_pack_data < nghttp2_session_mem_send <
 * SendPendingData < CheckImmediate (~/work/p494-pihost-froze/replay-rb.md).
 *
 * pi's own CLI sets the same dispatcher (pi-coding-agent `configureHttpDispatcher`), which that package does not export. `install()` puts
 * npm undici's fetch on globalThis with it, because Node's bundled fetch can read compressed bodies wrong through npm undici's dispatcher.
 */
import { Agent, install, setGlobalDispatcher } from "undici";

setGlobalDispatcher(new Agent({ allowH2: false }));
install();
