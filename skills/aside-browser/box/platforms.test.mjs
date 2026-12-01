// Checks owner rule c230 in the box Chrome: a runner whose Chrome resolves every host to a local server (so no request leaves
// this host) refuses a platform page on goto, after a redirect and as a subresource, and still loads a normal page; then the
// runner's Node side refuses platform hosts in fetch, a fetch redirect and http.get. Image and video files on the platforms' CDNs load
// (c230 exception, p63 and p65), and the wrapper maps each host the runner EXCLUDEs to the local server ahead of the runner's rules.
// Run with: node --test --test-force-exit --test-isolation=none skills/aside-browser/box/platforms.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { patternGlob, platformHostRule } from "./platforms.mjs";

const BOX = new URL("./box.mjs", import.meta.url).pathname;
const hits = [];
let server, port, tmp, box;

const PAGES = {
  "/": () => [200, {}, "<!doctype html><title>normal</title>"],
  "/redirect": () => [302, { location: "http://www.tiktok.com/landing" }, ""],
  "/to-instagram": () => [302, { location: "http://www.instagram.com/" }, ""],
  "/embed": () => [200, {}, '<!doctype html><title>embed</title><img src="http://www.instagram.com/a.png"><script src="http://abs.twimg.com/s.js"></script><iframe src="http://www.youtube.com/embed/x"></iframe><img src="http://www.rednote.com/a.png"><img src="http://www.google.com/search?q=x"><img src="http://www.google.de/search?q=x"><img src="http://www.bing.com/search?q=x">'],
  "/media": () => [200, {}, '<!doctype html><title>media</title><img src="http://scontent-icn2-1.cdninstagram.com/v/t51.2885-15/a.jpg"><img src="http://instagram.ficn2-2.fna.fbcdn.net/v/t51.2885-15/b.jpg"><script src="http://static.cdninstagram.com/rsrc.php/a.js"></script><img src="http://p16-sign-va.tiktokcdn.com/a.jpeg"><img src="http://scontent.fccp1-1.fna.fbcdn.net/v/t39.30808-6/a.jpg"><img src="http://i.ytimg.com/vi/x/a.jpg"><img src="http://media.licdn.com/dms/image/a.jpg"><img src="http://sns-webpic-qc.xhscdn.com/a.jpg"><img src="http://pbs.twimg.com/media/a.jpg">'],
};

/** A Chrome wrapper that keeps the runner's own --host-resolver-rules first and then maps every other host to the local server. */
function wrapper() {
  const real = process.env.BOX_CHROME || (fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : chromium.executablePath());
  const file = path.join(tmp, "chrome");
  fs.writeFileSync(file, `#!/usr/bin/env python3
import os, sys
flag = "--host-resolver-rules="
given = [r for a in sys.argv[1:] if a.startswith(flag) for r in a[len(flag):].split(", ")]
local = [r.replace("EXCLUDE ", "MAP ", 1) + " 127.0.0.1:${port}" for r in given if r.startswith("EXCLUDE ")]
rules = local + [r for r in given if not r.startswith("EXCLUDE ")] + ["MAP * 127.0.0.1:${port}"]
os.execv(${JSON.stringify(real)}, [${JSON.stringify(real)}, *[a for a in sys.argv[1:] if not a.startswith(flag)], flag + ", ".join(rules)])
`, { mode: 0o755 });
  return file;
}

function startBox(env) {
  const proc = spawn(process.execPath, [BOX], { env, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  let next = 0;
  createInterface({ input: proc.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
  });
  return {
    run: (code) => new Promise((resolve) => {
      const id = ++next;
      waiting.set(id, resolve);
      proc.stdin.write(JSON.stringify({ id, code }) + "\n");
    }),
    stop: () => new Promise((resolve) => { proc.once("exit", resolve); proc.stdin.end(); }),
  };
}

const RULES = new URL("../../../packages/sieun-rules/", import.meta.url);
const LIST = JSON.parse(fs.readFileSync(new URL("src/platform-hosts.json", RULES), "utf8"));
const PATTERN = JSON.parse(fs.readFileSync(new URL("test/platform-host-pattern.json", RULES), "utf8"));
const CASES = JSON.parse(fs.readFileSync(new URL("test/platform-host-cases.json", RULES), "utf8"));
const MEDIA = ["scontent-icn2-1.cdninstagram.com/v/t51.2885-15/a.jpg", "p16-sign-va.tiktokcdn.com/a.jpeg"];
const platformHits = () => hits.filter((h) => !MEDIA.includes(h) && platformHostRule(LIST)(h.split(/[:/]/)[0]));

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "box-c230-test-"));
  server = http.createServer((req, res) => {
    hits.push(`${req.headers.host}${req.url}`);
    const host = String(req.headers.host).split(":")[0];
    const [status, headers, body] = host === "normal.test" || host === "127.0.0.1" ? (PAGES[req.url] ?? (() => [404, {}, ""]))() : [200, {}, "<title>platform</title>"];
    res.writeHead(status, { "content-type": "text/html", ...headers });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  box = startBox({ ...process.env, BOX_CHROME: wrapper(), BOX_HTTP_CACHE: path.join(tmp, "cache") });
});

after(async () => {
  await box?.stop();
  server?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("chrome: a normal page loads", async () => {
  const msg = await box.run(`await openTab("http://normal.test/"); console.log(await page.title())`);
  assert.equal(msg.error, undefined);
  assert.equal(msg.out, "normal");
});

test("chrome: openTab and page.goto of a platform URL are refused under c230", async () => {
  const direct = await box.run(`await openTab("http://www.instagram.com/")`);
  assert.match(String(direct.error), /c230/);
  const goto = await box.run(`await openTab("http://normal.test/"); await page.goto("http://instagram.com/reels/")`);
  assert.match(String(goto.error), /c230/);
  for (const url of ["http://www.rednote.com/explore", "http://www.google.com/search?q=virev", "http://www.google.de/search?q=virev", "http://www.google.co.kr/search?q=virev", "http://www.bing.com/search?q=virev"])
    assert.match(String((await box.run(`await openTab(${JSON.stringify(url)})`)).error), /c230/, url);
  assert.deepEqual(platformHits(), []);
});

test("chrome: a redirect that lands on a platform host is refused under c230", async () => {
  const msg = await box.run(`await openTab("http://normal.test/redirect")`);
  assert.match(String(msg.error), /c230/);
  assert.match(String(msg.error), /refused http:\/\/www\.tiktok\.com\/landing/);
  assert.deepEqual(platformHits(), []);
});

test("chrome: platform subresources and frames never load, and the page does", async () => {
  const msg = await box.run(`await openTab("http://normal.test/embed"); await sleep(500); console.log(await page.title(), await page.evaluate(() => document.images[0].naturalWidth))`);
  assert.equal(msg.error, undefined);
  assert.equal(msg.out, "embed 0");
  assert.ok(hits.includes("normal.test/embed"));
  assert.deepEqual(platformHits(), []);
});

test("chrome: media files on the Instagram, Facebook, TikTok, YouTube, LinkedIn, Xiaohongshu and X CDNs load, and static.cdninstagram.com stays refused", async () => {
  const msg = await box.run(`await openTab("http://normal.test/"); const failed = {};
    page.on("requestfailed", (r) => { failed[new URL(r.url()).hostname] = r.failure().errorText; });
    await page.goto("http://normal.test/media"); await sleep(1000); console.log(JSON.stringify(failed))`);
  assert.equal(msg.error, undefined);
  const failed = JSON.parse(msg.out);
  for (const hit of MEDIA) assert.ok(hits.includes(hit), hit);
  // A media file loads unless Chrome's HSTS preload list sends it out as https, where it fails TLS against the local http server.
  for (const host of ["i.ytimg.com", "media.licdn.com", "sns-webpic-qc.xhscdn.com", "pbs.twimg.com"])
    assert.ok(hits.some((h) => h.startsWith(`${host}/`)) || failed[host] === "net::ERR_SSL_PROTOCOL_ERROR", `${host}: ${failed[host]}`);
  // fbcdn.net is on Chrome's HSTS preload list, so the request goes out as https and fails TLS against the local http server.
  for (const host of ["instagram.ficn2-2.fna.fbcdn.net", "scontent.fccp1-1.fna.fbcdn.net"]) assert.equal(failed[host], "net::ERR_SSL_PROTOCOL_ERROR", host);
  assert.match(failed["static.cdninstagram.com"], /BLOCKED_BY_CLIENT|NAME_NOT_RESOLVED/);
  assert.deepEqual(platformHits(), []);
  const api = await box.run(`await openTab("http://www.instagram.com/api/v1/users/web_profile_info/?username=u")`);
  assert.match(String(api.error), /c230/);
});

test("hosts: the shared cases agree, and Chrome's rules exclude the CDN media hosts under a platform host", async () => {
  const { isPlatformHost, CHROME_ARGS } = await import("./platforms.mjs");
  assert.deepEqual(CASES.refused.filter((h) => !isPlatformHost(h)), []);
  assert.deepEqual(CASES.passes.filter((h) => isPlatformHost(h)), []);
  assert.match(CHROME_ARGS[0], /MAP \*\.instagram\.com ~NOTFOUND/);
  assert.match(CHROME_ARGS[0], /MAP ttwid\.bytedance\.com ~NOTFOUND, .*MAP \*\.bing\.com ~NOTFOUND/);
  assert.doesNotMatch(CHROME_ARGS[0], /undefined/);
  assert.match(CHROME_ARGS[0], /EXCLUDE us\.tiktok\.com, EXCLUDE \*\.us\.tiktok\.com$/);
  assert.doesNotMatch(CHROME_ARGS[0], /cdninstagram|fbcdn|googleusercontent|ytimg|licdn|xhscdn|pbs\.twimg/);
});

test("hosts: a pattern entry refuses every host it fully matches, and its CDP Fetch glob pauses each of their URLs", () => {
  const isPlatform = platformHostRule({ ...LIST, platform: [...LIST.platform, PATTERN.entry] });
  assert.deepEqual(PATTERN.refused.filter((h) => !isPlatform(h)), []);
  assert.deepEqual(PATTERN.passes.filter((h) => isPlatform(h)), []);
  const glob = patternGlob(PATTERN.entry.pattern);
  assert.equal(glob, "*://*google.*");
  const paused = new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
  for (const host of PATTERN.refused.filter((h) => h === h.toLowerCase() && !h.endsWith(".")))
    for (const path of ["/search?q=virev", "/maps"]) assert.match(`https://${host}${path}`, paused, host);
  assert.equal(patternGlob("a\\.com|b\\.com"), "*");
  assert.equal(patternGlob("goo?gle\\.com"), "*://*go*");
});

test("node: the runner's fetch, page.request and a fetch redirect refuse platform hosts", async () => {
  const msg = await box.run(`
    for (const go of [() => fetch("http://www.instagram.com/"), () => fetch("http://127.0.0.1:${port}/to-instagram"), () => page.request.get("http://www.youtube.com/")])
      console.log(await go().then(() => "went", (e) => String(e.message).includes("c230") ? "refused" : String(e)));`);
  assert.equal(msg.error, undefined);
  assert.equal(msg.out, "refused\nrefused\nrefused");
  assert.deepEqual(platformHits(), []);
});

test("node: http.get of a platform host is refused before DNS", async () => {
  const { refuseInNode } = await import("./platforms.mjs");
  refuseInNode();
  const err = await new Promise((resolve) => http.get("http://m.tiktok.com/", () => resolve(null)).on("error", resolve));
  assert.match(String(err?.message), /c230/);
});
