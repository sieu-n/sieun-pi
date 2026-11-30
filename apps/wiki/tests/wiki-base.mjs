// The wiki server the HTTP tests call: the one tests/run.mjs --content starts from this checkout over a temp content root
// (`npm run test:content`), named in WIKI_TEST_BASE. A test never calls the live wiki on :5176 (p1731), so with no
// WIKI_TEST_BASE this throws instead of falling back to it.

// Every request to the wiki server takes its own socket, because the server closes a keep-alive socket idle for 5 s,
// and a test file whose event loop is held past that loses a socket already carrying its next request (ECONNRESET,
// turbo-force run 39507516434).
export const wikiFetch = (url, init = {}) => fetch(url, { ...init, headers: { ...init.headers, connection: 'close' } });

export async function wikiBase() {
	const base = process.env.WIKI_TEST_BASE;
	if (!base) throw new Error('no WIKI_TEST_BASE: run this file through `npm run test:content`, which starts a wiki server over a temp content root');
	return base;
}
