// Guards the 10-16 and 10-17 wait: 35 creator pages sat about 25 h on the sieun/dev tip before anyone pushed them to GitHub, and on 10-18 five
// blog changes waited 7 h, with no duty reading the gap between the tip and origin/sieun/dev.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readShip, unshippedBlogChanges, visitsOutput, type TipCommit } from "../scripts/duties/seo-search-visits.ts";

const NOW = Date.parse("2026-10-17T11:00:00Z");
const pages: TipCommit[] = Array.from({ length: 35 }, (_, index) => ({
  sha: `c${String(index).padStart(39, "0")}`, committedAt: Date.parse("2026-10-16T10:00:00Z") + index * 1000, subject: `feat(blog): creator page ${index}` }));
const fresh: TipCommit[] = Array.from({ length: 5 }, (_, index) => ({
  sha: `f${String(index).padStart(39, "0")}`, committedAt: NOW - 7 * 3_600_000, subject: `feat(blog): edition ${index}` }));

test("blog_hygiene counts the apps/blog commits on the tip that GitHub lacks after 24 h, and reads the local dev/sieun tip, never the retired sieun/dev or the stale Mac ref", async () => {
  assert.equal(unshippedBlogChanges([...fresh, ...pages], NOW).length, 35);
  const output = visitsOutput({ ship: { tipRef: "dev/sieun", commits: [...fresh, ...pages], checked: 52 }, copy: { pages: 0, banned: [] } }, NOW);
  assert.equal(output.metrics.blog_hygiene, 35);
  assert.equal(output.n.blog_hygiene, 52);
  assert.match(output.flagged!.find(slice => slice.kind === "unshipped_blog_changes")!.excerpt, /^35 of 40 apps\/blog commits on dev\/sieun .* not on origin\/dev\/sieun .* c0{9} 25 h/);
  assert.equal(visitsOutput({ ship: { error: "git fetch: timeout" }, copy: { pages: 0, banned: [] } }, NOW).metrics.blog_hygiene, 999_999);

  const calls: string[][] = [];
  const read = await readShip(async args => {
    calls.push(args);
    if (args[0] === "log") return `${pages[0]!.sha}\t${pages[0]!.committedAt / 1000}\tfeat(blog): creator page 0\n`;
    if (args[0] === "rev-list") return "12\n";
    return "";
  });
  assert.deepEqual(calls[0], ["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/dev/sieun:refs/remotes/origin/dev/sieun"]);
  assert.deepEqual(read, { tipRef: "dev/sieun", commits: [pages[0]], checked: 12 });
  assert.ok(calls.every(args => !args.some(arg => arg.includes("mac/") || arg.includes("sieun/dev"))));
  assert.deepEqual(calls.at(-2)!.slice(1), ["--format=%H%x09%ct%x09%s", "refs/heads/dev/sieun", "^refs/remotes/origin/dev/sieun", "--", "apps/blog"]);
});
