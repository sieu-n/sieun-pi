/**
 * Every file a test agent's fence shows from the owner's box holds no token-shaped string (p551, 12-03). The fence shows his home as an
 * empty folder with only `homeShown` in it, plus the paths `absentOf` keeps (kernel code, fence-bin, skill and rule link targets, PATH
 * folders, its checkout) and its writable folders. A key in any of them reaches every test agent, as the live 'virev' key in
 * ~/.prime/agent/auth.json would have, had auth.json stayed on the list.
 *
 * The scan runs on the real box, so it reads this box's files as they are today. It walks each shown tree with rg at its real path, as
 * the fence binds it, without following links inside it: a link there reads only when its target is shown too. It skips files over
 * 5 MB and binary files (rg stops at the first NUL byte), and fails naming each file and pattern, never the value. A hit means the path leaves `HOME_ALLOW`, or the fence covers the file (`hidden`), or the value is public and goes in `KNOWN` below.
 */
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import "../../src/durable/test-fence.ts";
import { type Fence, fenceOf, homeShown, inside } from "../../src/durable/fence.ts";

/**
 * Each pattern a key of ours or a vendor's has, by name. The value is the first group, or the whole match when there is none. `digit`
 * drops a value with no digit, such as a variable name. `pre` is the form rg walks with where rg lacks what the pattern uses, a back
 * reference or a look-behind, or where a leading class slows its walk.
 */
const PATTERNS: readonly { name: string; rx: RegExp; pre?: string; digit?: boolean }[] = [
  { name: "gho_/ghp_/ghu_/ghr_/ghs_", rx: /\bgh[opurs]_[A-Za-z0-9]{30,}/g },
  { name: "github_pat_", rx: /\bgithub_pat_[A-Za-z0-9_]{40,}/g },
  { name: "glsa_", rx: /\bglsa_[A-Za-z0-9_]{20,}/g },
  // An sk- key never follows a letter, digit, dash, plus or slash, as one inside a base64 hash does, such as a dist-info RECORD's sha256=.
  { name: "sk-ant-", rx: /(?<![\w\-+/])sk-ant-[A-Za-z0-9_-]{20,}/g, pre: "\\bsk-ant-[A-Za-z0-9_-]{20,}" },
  { name: "sk-lf-", rx: /(?<![\w\-+/])sk-lf-[A-Za-z0-9-]{20,}/g, pre: "\\bsk-lf-[A-Za-z0-9-]{20,}" },
  { name: "sk-", rx: /(?<![\w\-+/])sk-[A-Za-z0-9_-]{20,}/g, pre: "\\bsk-[A-Za-z0-9_-]{20,}" },
  { name: "lin_api_", rx: /\blin_api_[A-Za-z0-9]{20,}/g },
  { name: "cfut_/cfat_", rx: /\bcf[ua]t_[A-Za-z0-9_-]{20,}/g },
  { name: "sbp_", rx: /\bsbp_[A-Za-z0-9]{20,}/g },
  { name: "phx_", rx: /\bphx_[A-Za-z0-9]{20,}/g },
  { name: "vca_", rx: /\bvca_[A-Za-z0-9]{20,}/g },
  { name: "vk_", rx: /\bvk_[A-Za-z0-9]{16,}/g },
  { name: "ya29.", rx: /\bya29\.[A-Za-z0-9_-]{20,}/g },
  { name: "xox", rx: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { name: "AKIA", rx: /\bAKIA[0-9A-Z]{16}\b/g },
  // A certificate is public, and npm's docs name the header alone, so only a private key with its body counts.
  { name: "-----BEGIN PRIVATE KEY", rx: /-----BEGIN ([A-Z ]*PRIVATE KEY)-----\s*([A-Za-z0-9+/=\s:,-]{100,}?)-----END \1-----/g, pre: "-----BEGIN [A-Z ]*PRIVATE KEY-----" },
  { name: "KEY=/TOKEN=/SECRET= long value", rx: /\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET)(?:_[A-Z0-9]+)*\s*=\s*["']?([A-Za-z0-9_\-+/=]{32,})/g, digit: true,
    pre: "(?:KEY|TOKEN|SECRET)(?:_[A-Z0-9]+)*\\s*=\\s*[\"']?[A-Za-z0-9_\\-+/=]{32,}" },
  // ~/.prime/agent/auth.json keeps the 'virev' key as {"virev":{"type":"api_key","key":"<40 characters>"}}.
  { name: "JSON key/token/secret long value", rx: /"(?:key|apiKey|api_key|token|accessToken|access_token|refreshToken|refresh_token|secret|password)"\s*:\s*"([A-Za-z0-9_\-+/=.]{32,})"/g, digit: true },
];

/** A value in docs or a test fixture, such as sk-proj-xxxx, ghp_abcdefghij... or AWS's AKIAIOSFODNN7EXAMPLE. */
const PLACEHOLDER = /abcdefgh|x{6}|EXAMPLE|0{8}/i;
/**
 * Public by design: a PostHog project key (phc_), write-only, which PostHog puts in every page (browser-use and our packages hold one),
 * and dotenvx's DOTENV_PUBLIC_KEY, which only encrypts (our checkouts and dotenvx's README hold them).
 */
const PUBLIC = /^phc_|^DOTENV_PUBLIC_KEY/;
/** Words joined by dashes, such as sk-prompt-state-selector or x-aws-ec2-metadata-token-ttl-seconds, which no key is. */
const WORDS = /^[a-z]{1,15}\d{0,3}(?:-[a-z]{1,15}\d{0,3}){2,}$/;

/**
 * Public values that match a pattern, by the first 16 hex digits of the sha256 of the value (a key body with its whitespace removed),
 * so this file holds none of them. Each line says what it is and where the 12-03 scan found it.
 */
const KNOWN: ReadonlyMap<string, string> = new Map([
  ["d479a85aa6bbb150", "the public key in Chromium's reading_mode_gdocs_helper_manifest.json, ~/.cache/ms-playwright"],
  ["defcda422e024b45", "the test key in Go's crypto/x509/platform_root_key.pem, ~/.local/go"],
  ["26abe7484c6f2645", "the example OPENSSH key in dotenvx's `set` help text, pnpm store"],
  ["7d824d475b02956a", "Convex CLI's LOCAL_BACKEND_INSTANCE_SECRET constant, the hex of a sentence, pnpm store"],
  ["67f1ca2bb9336754", "the DOTENV_PUBLIC_KEY in dotenvx's README, a public key by design, pnpm store"],
  ["2dd745ff991276ae", "a whsec_ value in a webhook API's OpenAPI example, pnpm store"],
  ["015cd984f819bfaa", "an sk- slug in a prose sample of sieun-pi apps/wiki/tests/strong-tokens.test.mjs, which no token check may flag, pi-host releases"],
]);

export interface Hit { file: string; pattern: string; count: number }

const hashOf = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 16);

/** The patterns in `text` and how often each matches, never the value. */
export function patternsIn(text: string): { pattern: string; count: number }[] {
  return PATTERNS.flatMap(({ name, rx, digit }) => {
    const count = [...text.matchAll(rx)].filter(m => !PUBLIC.test(m[0]))
      .map(m => m[2] !== undefined ? m[2].replace(/\s/g, "") : m[1] ?? m[0])
      // A value that starts with a slash is a path, such as INFRA_KEY_FILE = '/etc/...'.
      .filter(value => (!digit || /\d/.test(value)) && !value.startsWith("/") && !PLACEHOLDER.test(value) && !PUBLIC.test(value) && !WORDS.test(value)
        && !KNOWN.has(hashOf(value))).length;
    return count ? [{ pattern: name, count }] : [];
  });
}

/**
 * A vendor's tests, test data, examples and docs, which ship sample keys: Go's crypto testdata, the Google Cloud SDK's vendored test
 * certs, the AWS CLI's examples. It counts only in a toolchain tree, never in a checkout or a writable folder, where a key of ours may sit.
 */
const VENDOR_SAMPLES = /\/(?:tests?|testdata|test_data|__tests__|fixtures?|examples?|dummyserver|docs?)\/|_test\.(?:go|py)$|\/test_[^/]*\.py$/;

/** An installed package's folder, which counts as a toolchain tree wherever it sits, such as a checkout's .venv or node_modules. */
const PACKAGES = /\/(?:node_modules|site-packages)\//;

/**
 * Whether git tracks `file` in the repo that holds it. A tracked file is skipped: the agent is there to read that repo, which its remote
 * already holds, and its tests keep fake keys on purpose, such as auto-sns-agent's redaction and dotenvx tests. A file git leaves out,
 * such as one under .git or an ignored output, is scanned.
 */
const tracked = (file: string): boolean => spawnSync("git", ["-C", dirname(file), "ls-files", "--error-unmatch", "--", basename(file)], { stdio: "ignore" }).status === 0;

/**
 * Where `scan` keeps the identity of each file whose text it read and found clean, one list per `cache` name: a file keeps its device,
 * inode, size and ctime until its bytes change, and only root can set a ctime. Each list holds a hash of the patterns' code too, so an edit
 * of `PATTERNS` or the values they pass reads every file again. On 12-05 the three box scans read 71 GB of files on each run, 66 GB of it
 * in the app repo and 57 GB of that in apps/search's vitest compile cache, so each pi-host release's test stage peaked at 55 to 75 GB of
 * page cache (~/work/p588-pytest-stage/memory/notes.md).
 */
const CACHE_DIR = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "pi-host", "fence-allow-scan");
const RULES = createHash("sha256").update(JSON.stringify([PATTERNS.map(p => [p.name, String(p.rx), p.pre, p.digit]), String(PLACEHOLDER), String(PUBLIC), String(WORDS),
  [...KNOWN.keys()], patternsIn.toString()])).digest("hex").slice(0, 16);
/** The path bytes of one rg call, half of Linux's 2 MB ARG_MAX, which also holds the environment. */
const BATCH_BYTES = 1 << 20;
/**
 * rg calls at once. rg searches the files it is given by name on about one core: on 12-05 200,000 of the app repo's .git objects took
 * 18.7 s in one call after another and 5.3 s four at a time, and a first run of the box scans took 1,597 s against 721 s for rg's own walk.
 */
const RG_AT_ONCE = 8;

const idOf = (file: string): { id?: string; size: number } => {
  try {
    const { dev, ino, size, ctimeNs } = statSync(file, { bigint: true });
    return { id: createHash("sha1").update(`${dev}:${ino}:${size}:${ctimeNs}`).digest("base64url").slice(0, 12), size: Number(size) };
  } catch { return { size: 0 }; }
};

/**
 * One rg walk over the real paths of `roots` that lists files of 5 MB or less, then rg's patterns over each file whose text changed since a
 * scan with the same `cache` name found it clean (all files without `cache`), then each listed file's patterns, minus files under
 * `covered`, files git tracks, and in a toolchain tree (`vendor`, `PACKAGES`) files in `VENDOR_SAMPLES`. A file rg cannot read is one a
 * test agent cannot read either. rg searches a file it is given by name past a NUL byte, so only the text before the first NUL counts,
 * as in rg's own walk.
 */
export async function scan(roots: readonly string[], covered: readonly string[] = [], vendor = false, cache?: string): Promise<{ hits: Hit[]; tooBig: number; unread: number; read: number; bytes: number }> {
  const present = [...new Set(roots.filter(existsSync).map(path => realpathSync(path)))];
  if (!present.length) return { hits: [], tooBig: 0, unread: 0, read: 0, bytes: 0 };
  const rg = (args: string[], paths: readonly string[] = present) => spawnSync("rg", ["--hidden", "--no-ignore", ...args, "--", ...paths], { encoding: "utf8", maxBuffer: 1 << 30 });
  // 2 means rg also met a file it could not read, which it names on stderr.
  const ok = (run: ReturnType<typeof rg>) => assert.ok(run.status !== null && run.status <= 2 && run.stdout !== undefined, `rg failed with status ${run.status}: ${run.stderr.slice(0, 500)}`);
  const lines = (text: string) => text.split("\n").filter(Boolean);
  const walk = rg(["--files", "--max-filesize", "5M"]);
  ok(walk);
  const files = lines(walk.stdout);
  const cacheFile = cache && join(CACHE_DIR, `${cache.replace(/\W+/g, "-")}-${RULES}`);
  const clean = new Set<string>();
  if (cacheFile) try { for (const id of lines(readFileSync(cacheFile, "utf8"))) clean.add(id); } catch {}
  const ids = files.map(idOf);
  const toRead = files.filter((_, at) => !clean.has(ids[at]!.id ?? ""));
  const bytes = files.reduce((sum, _, at) => clean.has(ids[at]!.id ?? "") ? sum : sum + ids[at]!.size, 0);
  const prefilter = PATTERNS.map(p => `(?:${p.pre ?? p.rx.source})`).join("|");
  const listed: string[] = [];
  const unread: string[] = lines(walk.stderr);
  const batches: string[][] = [];
  for (let at = 0; at < toRead.length;) {
    let end = at, size = 0;
    while (end < toRead.length && (end === at || size + Buffer.byteLength(toRead[end]!) < BATCH_BYTES)) size += Buffer.byteLength(toRead[end++]!) + 1;
    batches.push(toRead.slice(at, end));
    at = end;
  }
  const search = (paths: string[]) => new Promise<void>((done, fail) => {
    const child = spawn("rg", ["--hidden", "--no-ignore", "-l", "-e", prefilter, "--", ...paths], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", fail);
    child.on("close", status => {
      if (status === null || status > 2) { fail(new Error(`rg failed with status ${status}: ${stderr.slice(0, 500)}`)); return; }
      listed.push(...lines(stdout));
      unread.push(...lines(stderr));
      done();
    });
  });
  await Promise.all(Array.from({ length: RG_AT_ONCE }, async () => { for (let batch = batches.shift(); batch; batch = batches.shift()) await search(batch); }));
  const textOf = (file: string) => { const text = readFileSync(file, "utf8"); const nul = text.indexOf("\0"); return nul < 0 ? text : text.slice(0, nul); };
  // A file gone since rg listed it, such as a svelte-check run's output, holds nothing now.
  const found = listed.flatMap(file => existsSync(file) ? patternsIn(textOf(file)).map(p => ({ file, ...p })) : []);
  if (cacheFile) {
    const dirty = new Set([...found.map(hit => hit.file), ...unread.flatMap(line => line.match(/^rg: (.+?): /)?.[1] ?? [])]);
    const keep = files.flatMap((file, at) => dirty.has(file) ? [] : ids[at]!.id ?? []);
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(`${cacheFile}.${process.pid}`, `${keep.join("\n")}\n`);
    renameSync(`${cacheFile}.${process.pid}`, cacheFile);
  }
  const hits = found.filter(hit => !covered.some(path => inside(hit.file, path)) && !((vendor || PACKAGES.test(hit.file)) && VENDOR_SAMPLES.test(hit.file)))
    .filter(hit => !tracked(hit.file));
  return { hits, tooBig: lines(rg(["--files"]).stdout).length - files.length, unread: unread.length, read: toRead.length, bytes };
}

/** The paths `fence` shows from the box beyond `homeShown`: the kept paths, the targets of the links made again, and its writable folders. */
export function shownBy(fence: Fence, home: string): string[] {
  const allowed = homeShown(home).filter(existsSync).map(path => realpathSync(path));
  const links = (fence.absent?.links ?? []).map(([to, link]) => resolve(dirname(link), to));
  return [...fence.absent?.keep ?? [], ...links, ...fence.writable].filter(existsSync).map(path => realpathSync(path))
    .filter(path => !allowed.some(root => inside(path, root)));
}

const report = (hits: readonly Hit[]): string => hits.map(h => `${h.file} (${h.pattern}, ${h.count})`).join("\n");

const dir = mkdtempSync(join(tmpdir(), "pi-host-allow-scan-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("the scan names a file and pattern for each planted key, the 'virev' key's shape among them, and prints no value", async () => {
  const tree = join(dir, "planted");
  mkdirSync(join(tree, "deep"), { recursive: true });
  const value = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
  writeFileSync(join(tree, "auth.json"), JSON.stringify({ virev: { type: "api_key", key: value } }));
  writeFileSync(join(tree, "deep", "env.sh"), `export GITHUB_TOKEN=gho_${value}\nOPENAI_API_KEY=sk-proj-${value}\n`);
  writeFileSync(join(tree, "plain.md"), "KEY=see the docs\nAPI_KEY_NAME_FOR_THE_VERY_LONG_EXAMPLE_ONLY=\naccessKeyId: AKIAIOSFODNN7EXAMPLE\nsk-prompt-state-selector-name\n");
  const { hits } = await scan([tree]);
  const named = hits.map(h => `${h.file.slice(realpathSync(tree).length + 1)} ${h.pattern}`).sort();
  assert.deepEqual(named, ["auth.json JSON key/token/secret long value", "deep/env.sh KEY=/TOKEN=/SECRET= long value",
    "deep/env.sh gho_/ghp_/ghu_/ghr_/ghs_", "deep/env.sh sk-"]);
  assert.ok(!report(hits).includes(value.slice(0, 12)));
  assert.deepEqual((await scan([tree], [join(tree, "deep")])).hits.map(h => h.pattern), ["JSON key/token/secret long value"]);
});

test("a scan with a cache name reads again only a file whose bytes changed since it read it clean, and finds a key written there", async () => {
  const tree = join(dir, "cached");
  mkdirSync(join(tree, "deep"), { recursive: true });
  writeFileSync(join(tree, "a.md"), "nothing here\n");
  writeFileSync(join(tree, "deep", "b.md"), "nor here\n");
  writeFileSync(join(tree, "bin.dat"), `a\0b\nGITHUB_TOKEN=gho_${"a1b2c3d4e5".repeat(4)}\n`);
  const name = `test-${process.pid}`;
  after(() => { for (const file of readdirSync(CACHE_DIR).filter(file => file.startsWith(`${name}-`))) rmSync(join(CACHE_DIR, file), { force: true }); });
  assert.deepEqual(await scan([tree], [], false, name), { hits: [], tooBig: 0, unread: 0, read: 3, bytes: 84 });
  assert.equal((await scan([tree], [], false, name)).read, 0);
  writeFileSync(join(tree, "deep", "b.md"), `OPENAI_API_KEY=sk-proj-${"a1b2c3d4e5".repeat(4)}\n`);
  const again = await scan([tree], [], false, name);
  assert.deepEqual([again.read, again.hits.map(h => `${basename(h.file)} ${h.pattern}`).sort()], [1, ["b.md KEY=/TOKEN=/SECRET= long value", "b.md sk-"]]);
  assert.equal((await scan([tree], [], false, name)).read, 1, "a file with a hit stays out of the cache");
  const [list] = readdirSync(CACHE_DIR).filter(file => file.startsWith(`${name}-`));
  assert.ok(list.endsWith(`-${RULES}`), "the list's name holds the hash of the pattern code");
  writeFileSync(join(CACHE_DIR, list), "\0garbage\nnot an id\n");
  assert.equal((await scan([tree], [], false, name)).read, 3, "a corrupt list reads every file");
  rmSync(join(CACHE_DIR, list));
  assert.equal((await scan([tree], [], false, name)).read, 3, "a missing list reads every file");
});

const home = homedir();
const onBox = process.platform === "linux" && existsSync(join(home, ".prime", "agent"));
const sieunPi = resolve(import.meta.dirname, "../../../..");
const app = join(home, "Documents", "Github", "auto-sns-agent");

test("every file in the home paths every test agent reads (homeShown) holds no token-shaped string", { skip: !onBox }, async () => {
  const { hits, tooBig, unread, read, bytes } = await scan(homeShown(home), [], true, "homeShown");
  console.log(`homeShown: ${hits.length} hits, ${tooBig} files over 5 MB skipped, ${unread} unreadable, ${read} files (${(bytes / 2 ** 30).toFixed(2)} GiB) read since the last clean scan`);
  assert.deepEqual(hits, [], `token-shaped strings in files every test agent reads; drop the path from HOME_ALLOW:\n${report(hits)}`);
});

for (const [where, cwd] of [["sieun-pi", sieunPi], ["an app repo", app]] as const) {
  test(`every other file a test agent at home in ${where} reads from this box holds no token-shaped string`, { skip: !onBox || !existsSync(cwd) }, async () => {
    const agentDir = join(dir, "agents", where.replace(/\W+/g, "-"));
    const fence = fenceOf({ agent: `allow-scan-${where}`, dir: agentDir }, { cwd }, home, "linux");
    const { hits, tooBig, unread, read, bytes } = await scan(shownBy(fence, home), fence.hidden, false, where);
    console.log(`${where}: ${hits.length} hits, ${tooBig} files over 5 MB skipped, ${unread} unreadable, ${read} files (${(bytes / 2 ** 30).toFixed(2)} GiB) read since the last clean scan`);
    assert.deepEqual(hits, [], `token-shaped strings in files a test agent reads; cover the file in fence.ts or drop the path:\n${report(hits)}`);
  });
}
