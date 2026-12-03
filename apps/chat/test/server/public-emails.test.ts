/**
 * The count of files at sieun-pi's origin/main with a pool login or an owner address, in agent factory's Area review
 * (scripts/duties/public-emails.ts). The fixtures use made-up addresses and a hash set of their own, so this file names no real one.
 */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addressKind, parseGrep, publicEmailReview, readPublicEmails } from "../../scripts/duties/public-emails.ts";

const OWNER = "made-up-owner@example.org";
const HASHES = new Set([createHash("sha256").update(OWNER).digest("hex")]);
const POOL = ["claude", "7@slack.green"].join("");
const VIREV_POOL = ["claude-virev", "12@slack.green"].join("");

test("pool logins and hashed owner addresses count, and made-up fixture addresses do not", () => {
  assert.equal(addressKind(POOL, HASHES), "pool login");
  assert.equal(addressKind(VIREV_POOL.toUpperCase(), HASHES), "pool login");
  assert.equal(addressKind(OWNER.toUpperCase(), HASHES), "owner address");
  assert.equal(addressKind(["sieun+", "qa@gmail.com"].join(""), HASHES), "owner address");
  assert.equal(addressKind("codex-b@privaterelay.appleid.com", HASHES), undefined);
  assert.equal(addressKind("claude-a@example.com", HASHES), undefined);
  const files = parseGrep([`origin/main:a/one.ts:${POOL}`, `origin/main:a/one.ts:${OWNER}`, "origin/main:b/two.ts:claude-a@example.com", `origin/main:c:3.ts:${VIREV_POOL}`, ""].join("\n"), "origin/main", HASHES);
  assert.deepEqual([...files].map(([path, kinds]) => [path, [...kinds]]), [["a/one.ts", ["pool login", "owner address"]], ["c:3.ts", ["pool login"]]]);
});

test("a ref with such files reads red with an item naming them, a clean ref reads 0 and green, and no checkout reads not measured", () => {
  const dir = mkdtempSync(join(tmpdir(), "public-emails-"));
  const git = (...args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  try {
    git("init", "-q");
    writeFileSync(join(dir, "pool.ts"), `export const login = "${POOL}";\n`);
    writeFileSync(join(dir, "fixture.ts"), `export const email = "claude-a@example.com";\n`);
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "dirty");
    const dirty = git("rev-parse", "HEAD").trim();
    writeFileSync(join(dir, "pool.ts"), `export const login = "claude-b@example.com";\n`);
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-am", "clean");

    const red = publicEmailReview("ag_agent-factory", readPublicEmails(dir, dirty, HASHES), "node public-emails.ts");
    assert.deepEqual(red.metrics, { public_files_with_private_emails: 1 });
    assert.deepEqual(red.lights.map(one => [one.value, one.color]), [[1, "red"]]);
    assert.match(red.flagged[0]!.excerpt, /^1 file at sieun-pi [0-9a-f]+, a public GitHub repo, .* In full: pool\.ts \(pool login\)\. .*`node public-emails\.ts` prints every file\.$/);
    assert.ok(!red.flagged[0]!.excerpt.includes(POOL));

    const green = publicEmailReview("ag_agent-factory", readPublicEmails(dir, "HEAD", HASHES));
    assert.deepEqual(green.metrics, { public_files_with_private_emails: 0 });
    assert.deepEqual(green.lights.map(one => [one.value, one.color]), [[0, "green"]]);
    assert.deepEqual(green.flagged, []);

    const none = publicEmailReview("ag_agent-factory", readPublicEmails(join(dir, "no-such"), "origin/main", HASHES));
    assert.deepEqual(none.metrics, {});
    assert.deepEqual(none.lights.map(one => one.color), ["amber"]);
    assert.match(none.flagged[0]!.excerpt, /^public_files_with_private_emails was not measured: git grep of origin\/main in .*no-such failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
