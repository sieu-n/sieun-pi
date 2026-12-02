/** The bytes of a Blob body sent so far, of all of them, for a call whose upload the page draws (`attach`). */
export type Progress = (sent: number, total: number) => void;

/** What `send` reads of an answer, from fetch or from the XMLHttpRequest of a call with `Progress`. */
export type Answer = { status: number; text: string; header: (name: string) => string | null };

/**
 * A Blob body whose sent bytes the page draws goes through XMLHttpRequest, since fetch tells the page nothing until the answer: on the owner's
 * phone link, 0.35 MB/s up at a 230 ms round trip on 12-01, a 6 MB photo showed no change for about 17 s. A network error rejects as fetch
 * does, with a TypeError, so `send` tries it again as it would a fetch. Same-origin, it sends the page's cookies, so it takes the page's
 * connection rather than the owner's own one (`ownConnection`).
 *
 * The "abort" listener leaves the signal when the request ends. The signal is `attach`'s AbortSignal.any of the file's `removed` and the
 * link's `lost`, and `removed` aborts only when the page forgets the file. On 12-02, while the listener stayed, WebKit kept such a signal
 * alive after a release reload, and through it the old page: its document, its DOM and the screenshots he had pasted, 29.3 MB of files
 * for 9 of them (~/work/p466-mac-memory/p466-reload-docs/report.md). Chrome freed the page.
 */
export function xhr(method: string, path: string, body: Blob, signal: AbortSignal | undefined, progress: Progress): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const stop = () => request.abort();
    request.open(method, path);
    request.setRequestHeader("content-type", body.type || "application/octet-stream");
    request.upload.onprogress = (e) => progress(e.loaded, e.lengthComputable ? e.total : body.size);
    request.onload = () => resolve({ status: request.status, text: request.responseText, header: (name) => request.getResponseHeader(name) });
    request.onerror = () => reject(new TypeError(`${method} ${path} did not reach the server`));
    request.onabort = () => reject(signal?.reason ?? new DOMException("The upload was stopped", "AbortError"));
    request.onloadend = () => signal?.removeEventListener("abort", stop);
    signal?.addEventListener("abort", stop, { once: true });
    progress(0, body.size);
    request.send(body);
  });
}
