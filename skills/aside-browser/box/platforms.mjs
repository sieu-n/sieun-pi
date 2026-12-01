// Owner rule c230 (2026-11-20, "NEVER EVER FUCKING RUN WITHOUT PROXY JUST STOP FOR NOW"): no crawl or platform read leaves
// without a paid proxy. The box Chrome has no paid proxy, so it refuses every platform host and its subdomains at four layers:
// Chrome's host resolver (every request of every frame, worker and context), CDP Fetch on each page (a clear
// net::ERR_BLOCKED_BY_CLIENT), page.goto (an error naming c230), and Node's DNS lookup in the runner (fetch, http and
// Playwright's page.request). The kernel guard (packages/sieun-rules/src/kernel-guard.py) and aside_browser read the same list.
// Owner rule c230 exception (#dev-app-search-prospect p63 and p65, 11-24): image and video files load straight from the platforms'
// CDNs. The media hosts and the page-code label come from sirocco's MEDIA_HOSTS and _CODE_HOST, so static.cdninstagram.com,
// which serves script bundles, stays refused.
import dns from "node:dns";
import fs from "node:fs";

const LIST = JSON.parse(fs.readFileSync(new URL("../../../packages/sieun-rules/src/platform-hosts.json", import.meta.url), "utf8"));
export const PLATFORM_SUFFIXES = LIST.platform_suffixes;
export const PLATFORM_FIXED = LIST.platform_fixed;
export const MEDIA_HOSTS = LIST.media_hosts;
const CODE_HOST = new RegExp(`^(?:${LIST.code_host_label})$`);
const SEARCH_HOST = new RegExp(`^(?:${LIST.search_host})$`);
const under = (host, names) => names.some((n) => host === n || host.endsWith(`.${n}`));

/** The crawler's order: a media host passes unless it serves page code, else a platform suffix, fixed host or Google search host is refused. */
export const isPlatformHost = (host) => {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  const labels = h.split(".");
  if (under(h, MEDIA_HOSTS)) return labels.length > 2 && CODE_HOST.test(labels[0]);
  return under(h, PLATFORM_SUFFIXES) || PLATFORM_FIXED.includes(h) || SEARCH_HOST.test(h);
};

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

// Chrome skips every MAP for a host an EXCLUDE matches, and its * also matches dots. So the resolver refuses the platform suffixes,
// the fixed hosts and www.google.* except a media host under them (us.tiktok.com), and CDP Fetch, goto and Node's lookup below
// refuse page-code hosts under a media name, such as static.cdninstagram.com, and a Google search host by the exact rule.
const EXCLUDED = MEDIA_HOSTS.filter((m) => under(m, PLATFORM_SUFFIXES));
export const CHROME_ARGS = [`--host-resolver-rules=${[
  ...PLATFORM_SUFFIXES.flatMap((h) => [`MAP ${h} ~NOTFOUND`, `MAP *.${h} ~NOTFOUND`]),
  ...PLATFORM_FIXED.map((h) => `MAP ${h} ~NOTFOUND`),
  "MAP www.google.* ~NOTFOUND",
  ...EXCLUDED.flatMap((m) => [`EXCLUDE ${m}`, `EXCLUDE *.${m}`]),
].join(", ")}`];

const PATTERNS = [...PLATFORM_SUFFIXES, ...MEDIA_HOSTS].flatMap((h) => [`*://${h}*`, `*://*.${h}*`])
  .concat(PLATFORM_FIXED.map((h) => `*://${h}*`), ["*://google.*", "*://www.google.*"])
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
