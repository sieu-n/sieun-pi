import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The platform guard (packages/sieun-rules/src/platform.ts), owner rule c230. From 11-19 to 11-25 seo's jobs read YouTube, TikTok and
// Instagram from us-metal02 through yt-dlp, curl and httpx. These commands are only fed to the handlers; nothing here runs them.
const root = realpathSync(mkdtempSync(join(tmpdir(), "global-rules-platform-")));
const saved = process.env.GLOBAL_RULES_LOG;
process.env.GLOBAL_RULES_LOG = join(root, "global-rules.log");
const guard = await import("../packages/sieun-rules/src/guard.ts");
const sendCheck = await import("../packages/sieun-rules/src/send-check.ts");
const platform = await import("../packages/sieun-rules/src/platform.ts");
test.after(() => {
  if (saved === undefined) delete process.env.GLOBAL_RULES_LOG;
  else process.env.GLOBAL_RULES_LOG = saved;
  rmSync(root, { recursive: true, force: true });
});

const event = (toolName, text) => ({ type: "tool_call", toolCallId: "t", toolName, input: toolName === "bash" ? { command: text } : { code: text } });
const call = (toolName, text) => guard.onToolCall(event(toolName, text), { cwd: root });
const cell = (command) => `r = await bash(${JSON.stringify(command)})\nprint(r.output)`;

const REFUSED = [
  "yt-dlp https://www.youtube.com/watch?v=aB-yneA_n7M",
  "yt-dlp -j --skip-download 'https://www.youtube.com/@HettoVT/shorts'",
  "yt_dlp --flat-playlist ytsearch5:clay tutorial",
  "uvx yt-dlp --dump-json https://youtu.be/x",
  "python3 -m yt_dlp https://www.tiktok.com/@u/video/1",
  "/home/sieun/scratch/ytvenv/bin/yt-dlp https://m.youtube.com/watch?v=x",
  "curl -s https://www.instagram.com/someprofile/",
  "curl -sL www.tiktok.com/@u",
  "wget -qO- https://www.youtube.com/feeds/videos.xml?channel_id=UC",
  "gallery-dl https://www.instagram.com/someprofile/",
  "U=https://www.facebook.com/somepage; curl \"$U\"",
  "cd /tmp && timeout 30 curl https://www.bing.com/search?q=x",
  "bash -lc 'curl https://www.google.com/search?q=virev'",
  "ssh us-metal02 'curl -s https://www.linkedin.com/in/x'",
  "echo $(curl -s https://static.cdninstagram.com/rsrc.php/a.js)",
  "curl -X POST https://ttwid.bytedance.com/ttwid/union/register/",
];

const PASSES = [
  "curl -s https://scontent-icn2-1.cdninstagram.com/v/t51.2885-15/a.jpg -o a.jpg",
  "curl -s https://p16-sign-va.tiktokcdn.com/a.jpeg -o a.jpeg",
  "wget https://i.ytimg.com/vi/x/hqdefault.jpg",
  "curl https://www.stripe.com/",
  "curl -s https://virev.ai/ https://example.com/",
  "curl -x http://user:pass@proxy.geonode.io:9000 https://www.instagram.com/someprofile/",
  "yt-dlp --proxy socks5://127.0.0.1:1080 https://www.youtube.com/watch?v=x",
  "HTTPS_PROXY=http://proxy.geonode.io:9000 curl https://www.instagram.com/x/",
  "export https_proxy=http://proxy.geonode.io:9000; curl https://www.instagram.com/x/",
  "curl -sS -X POST https://staging-crawler.virev.ai/api/crawl/fetch -d '{\"url\": \"https://www.youtube.com/@YouTube/about\"}'",
  "git commit -m 'refuse https://www.youtube.com reads'",
  "rg -n 'https://www.instagram.com' src",
  "echo https://www.tiktok.com/@u",
];

test("a shell fetcher aimed at a platform host is refused in a bash call and in an ipython cell, naming c230 and the crawler API", async () => {
  for (const command of REFUSED) {
    for (const [tool, text] of [["bash", command], ["ipython", cell(command)]]) {
      const verdict = await call(tool, text);
      assert.equal(verdict?.block, true, `${tool}: ${command}`);
      assert.match(verdict.reason, /c230[\s\S]*crawler\.virev\.ai\/api\/live/, command);
    }
  }
});

test("CDN media, company sites, proxied reads, the crawler API and commands that only name a URL pass", async () => {
  for (const command of PASSES) {
    assert.deepEqual(platform.judgePlatform(command), [], command);
    assert.equal(await call("bash", command), undefined, command);
  }
});

test("an OWNER_OK token does not lift the platform rule", async () => {
  const verdict = await call("bash", "OWNER_OK=chat/t1 yt-dlp https://www.youtube.com/watch?v=x");
  assert.equal(verdict?.block, true);
});

test("the kernel's run-time check refuses a yt-dlp command built at run time", async () => {
  const verdict = await sendCheck.judgeKernelCheck({ kind: "shell", text: "yt-dlp https://www.youtube.com/watch?v=aB-yneA_n7M", cwd: root });
  assert.equal(verdict.block, true);
  assert.match(verdict.reason, /global-rules platform guard/);
});

test("every shared case agrees with isPlatformHost", () => {
  const cases = JSON.parse(readFileSync(new URL("../packages/sieun-rules/test/platform-host-cases.json", import.meta.url), "utf8"));
  assert.deepEqual(cases.refused.filter((h) => !platform.isPlatformHost(h)), []);
  assert.deepEqual(cases.passes.filter((h) => platform.isPlatformHost(h)), []);
});

test("a pattern entry refuses every host it fully matches, such as Google search on each country domain", () => {
  const fixture = JSON.parse(readFileSync(new URL("../packages/sieun-rules/test/platform-host-pattern.json", import.meta.url), "utf8"));
  const live = JSON.parse(readFileSync(new URL("../packages/sieun-rules/src/platform-hosts.json", import.meta.url), "utf8"));
  const isPlatform = platform.platformHostRule({ ...live, platform: [...live.platform, fixture.entry] });
  assert.deepEqual(fixture.refused.filter((h) => !isPlatform(h)), []);
  assert.deepEqual(fixture.passes.filter((h) => isPlatform(h)), []);
});
