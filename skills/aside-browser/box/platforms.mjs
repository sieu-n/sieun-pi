// Owner rule c230 (2026-11-20, "NEVER EVER FUCKING RUN WITHOUT PROXY JUST STOP FOR NOW"): no crawl or platform read leaves
// without a paid proxy. The box Chrome has no paid proxy, so it refuses every platform host and its subdomains at four layers:
// Chrome's host resolver (every request of every frame, worker and context), CDP Fetch on each page (a clear
// net::ERR_BLOCKED_BY_CLIENT), page.goto (an error naming c230), and Node's DNS lookup in the runner (fetch, http and
// Playwright's page.request). The kernel guard (packages/sieun-rules/src/kernel-guard.py) and aside_browser read the same list, a copy of
// sirocco's hosts.json.
// Owner rule c230 exception (#dev-app-search-prospect p63 and p65, 11-24): image and video files load straight from the platforms'
// CDNs, except their page-code hosts such as static.cdninstagram.com, which serve script bundles.
import dns from "node:dns";
import fs from "node:fs";

const LIST = JSON.parse(fs.readFileSync(new URL("../../../packages/sieun-rules/src/platform-hosts.json", import.meta.url), "utf8"));
export const PLATFORM = LIST.platform;
export const MEDIA = LIST.media;

// A suffix entry covers its host and every name under it, an exact entry only its host, and a pattern entry each host its regular
// expression fully matches, such as Google search on every country domain (packages/sieun-rules/scripts/sync-platform-hosts.py lets no
// other match in).
const coverer = (entry) => {
  if (entry.match === "pattern") {
    const re = new RegExp(`^(?:${entry.pattern})$`);
    return (host) => re.test(host);
  }
  return (host) => host === entry.host || (entry.match === "suffix" && host.endsWith(`.${entry.host}`));
};
const covers = (entry, host) => coverer(entry)(host);

/** sirocco's hosts.json rule over `list`: under a media entry only a page-code host is a platform read; else a host a platform entry covers is one. */
export const platformHostRule = (list) => {
  const codeLabel = new RegExp(`^(?:${list.code_label})$`);
  const media = list.media.map(coverer);
  const platform = list.platform.map(coverer);
  return (host) => {
    const h = String(host || "").toLowerCase().replace(/\.$/, "");
    if (media.some((c) => c(h))) return codeLabel.test(h.split(".")[0]);
    return platform.some((c) => c(h));
  };
};
export const isPlatformHost = platformHostRule(LIST);

export function isPlatformUrl(url) {
  try {
    return isPlatformHost(new URL(String(url)).hostname);
  } catch {
    return false;
  }
}

export const refusal = (url) => Object.assign(
  new Error(`aside-box refused ${url}: owner rule c230 allows no crawl or platform read from our servers without a paid proxy, and the box Chrome has none. Read it through the crawler API, https://crawler.virev.ai/api/live/<platform>/<operation> for a known read or /api/crawl/fetch for any URL, or through the paid proxy. Image and video files on the platforms' CDNs and company sites load (packages/sieun-rules/src/platform-hosts.json)`),
  { code: "C230_REFUSED" },
);

// Chrome skips every MAP for a host an EXCLUDE matches, and its * also matches dots. So the resolver refuses the platform host entries
// except a media entry under one (us.tiktok.com), and CDP Fetch, goto and Node's lookup below refuse page-code hosts under a media
// entry, such as static.cdninstagram.com, by the exact rule. The resolver takes no regular expression, so a pattern entry is refused by
// those three alone.
const EXCLUDED = MEDIA.filter((m) => m.host && PLATFORM.some((p) => p.match === "suffix" && covers(p, m.host)));
export const CHROME_ARGS = [`--host-resolver-rules=${[
  ...PLATFORM.flatMap((e) => (e.match === "suffix" ? [`MAP ${e.host} ~NOTFOUND`, `MAP *.${e.host} ~NOTFOUND`] : e.match === "exact" ? [`MAP ${e.host} ~NOTFOUND`] : [])),
  ...EXCLUDED.flatMap((e) => [`EXCLUDE ${e.host}`, `EXCLUDE *.${e.host}`]),
].join(", ")}`];

const GROUP = /\((?:[^()\\]|\\.)*\)/g;
/** The CDP Fetch glob for a pattern entry: every URL that holds the text each matching host must hold, such as `*://*google.*` for
 *  `(?:www\.)?google\.(?:com|[a-z]{2})`, or `*` when no such text is plain to read. The requestPaused handler then applies the exact rule. */
export const patternGlob = (pattern) => {
  let top = pattern;
  for (let prev = ""; prev !== top;) [prev, top] = [top, top.replace(GROUP, "")];
  if (top.includes("|")) return "*";
  const rest = pattern.replace(/^(?:\((?:[^()\\]|\\.)*\)[?*])+/, "");
  const units = rest.match(/^(?:[a-z0-9-]|\\\.)+/i)?.[0].match(/[a-z0-9-]|\\\./gi) ?? [];
  if (/^[?*{]/.test(rest.slice(units.join("").length))) units.pop();
  const literal = units.join("").replace(/\\\./g, ".");
  return literal ? `*://*${literal}*` : "*";
};

const PATTERNS = [...PLATFORM, ...MEDIA].flatMap((e) => (e.match === "pattern" ? [patternGlob(e.pattern)] : e.match === "suffix" ? [`*://${e.host}*`, `*://*.${e.host}*`] : [`*://${e.host}*`]))
  .map((urlPattern) => ({ urlPattern, requestStage: "Request" }));
const BLOCKED = /ERR_BLOCKED_BY_CLIENT|ERR_NAME_NOT_RESOLVED|ERR_TUNNEL_CONNECTION_FAILED/;

/** Wraps page.goto so a platform URL throws refusal(), also when a redirect lands there, and fails every platform request of
 *  the page through CDP Fetch. Returns once Fetch is on, so a caller that awaits it before the first goto covers that load. */
export function guardPage(context, page) {
  const refused = [];
  const goto = page.goto.bind(page);
  page.goto = async (url, ...rest) => {
    if (isPlatformUrl(url)) throw refusal(url);
    const from = refused.length;
    try {
      return await goto(url, ...rest);
    } catch (e) {
      const hit = refused.slice(from)[0];
      if (hit && BLOCKED.test(String(e))) throw refusal(hit);
      throw e;
    }
  };
  return (async () => {
    const cdp = await context.newCDPSession(page);
    cdp.on("Fetch.requestPaused", ({ requestId, request, resourceType }) => {
      if (!isPlatformUrl(request.url)) return cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
      if (resourceType === "Document") refused.push(request.url);
      return cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
    });
    await cdp.send("Fetch.enable", { patterns: PATTERNS });
  })();
}

/** Makes Node's DNS lookup in this process refuse platform hosts, which covers fetch (each redirect too), http(s) and
 *  Playwright's APIRequestContext, and makes fetch throw that refusal instead of a bare "fetch failed". */
export function refuseInNode() {
  const lookup = dns.lookup;
  dns.lookup = function (host, ...rest) {
    if (!isPlatformHost(host)) return lookup.call(this, host, ...rest);
    const callback = rest[rest.length - 1];
    process.nextTick(() => callback(refusal(host)));
  };
  const lookupAsync = dns.promises.lookup;
  dns.promises.lookup = function (host, ...rest) {
    return isPlatformHost(host) ? Promise.reject(refusal(host)) : lookupAsync.call(this, host, ...rest);
  };
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input instanceof URL ? input.href : input);
    if (isPlatformUrl(url)) throw refusal(url);
    try {
      return await fetch(input, init);
    } catch (e) {
      throw e?.cause?.code === "C230_REFUSED" ? e.cause : e;
    }
  };
}
