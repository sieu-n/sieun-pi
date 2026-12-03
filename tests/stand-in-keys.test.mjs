/**
 * scripts/blind/stand-in-keys.mjs gives a blind run's checkout copy key files of its own (p551). Each case reads values only to hash or
 * compare them, and every failure message names a file and a variable, never a value.
 *
 * The fixture case builds a small real checkout with the app repo's dotenvx, so it runs where that checkout has its node_modules. The
 * second case runs the script against the real app checkout when it is on the box, and checks that no stand-in equals a real value.
 *
 * Run: node --test --test-force-exit --test-isolation=none --test-timeout=900000 tests/stand-in-keys.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { isPem, kindOf } from "../scripts/blind/stand-in-keys.mjs";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "blind", "stand-in-keys.mjs");
const APP = "/home/sieun/Documents/Github/auto-sns-agent";
const DOTENVX = join(APP, "node_modules", "@dotenvx", "dotenvx");
const noDotenvx = !existsSync(join(DOTENVX, "package.json")) && `no dotenvx in ${APP}/node_modules`;

const home = realpathSync(mkdtempSync(join(tmpdir(), "stand-in-keys-")));
after(() => rmSync(home, { recursive: true, force: true }));

const sha = value => createHash("sha256").update(value).digest("hex");
const run = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, HOME: home, ...env } });
/** Every variable of an env file as dotenvx reads it, decrypted with the .env.keys beside it. */
const dotenvxGet = file => JSON.parse(execFileSync(process.execPath, [join(DOTENVX, "src", "cli", "dotenvx.js"), "get", "-f", file, "--no-ops"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 }));
const keysOf = file => Object.fromEntries([...readFileSync(file, "utf8").matchAll(/^(DOTENV_PRIVATE_KEY\w*)=(.*)$/gm)].map(m => [m[1], m[2]]));
/** The shape `shaped` keeps: a hex string's length, or each character's class with any other character as it is. */
const shapeOf = value => /^[0-9a-f]+$/.test(value) ? `hex:${value.length}` : [...value].map(c => /[0-9]/.test(c) ? "9" : /[a-z]/.test(c) ? "a" : /[A-Z]/.test(c) ? "A" : c).join("");
const URLS = new Set(["CONVEX_URL", "CONVEX_SITE_URL", "CONVEX_SELF_HOSTED_URL", "PUBLIC_CONVEX_URL", "PUBLIC_CONVEX_SITE_URL", "VITE_CONVEX_URL"]);

/** All files under `root` named like a secret env file or .env.keys, relative, without node_modules and .git. */
function envFiles(root) {
  const out = [];
  const visit = (dir, depth) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 6 && !["node_modules", ".git", ".cache"].includes(entry.name)) visit(path, depth + 1);
      } else if (/^\.env(\..+)?$/.test(entry.name)) out.push(path.slice(root.length + 1));
    }
  };
  visit(root, 0);
  return out.sort();
}

/**
 * Checks the copy against the real checkout for each env file both have: the same names in the same order, every value opens with
 * the copy's own keys, vendor values are empty, a URL is the real one with no login in it, and no other stand-in or private key
 * hashes to any real value, while a PUBLIC_, VITE_ or NEXT_PUBLIC_ value equals the real one. Returns how many of each it checked.
 */
function checkAgainstReal(real, copy, rels) {
  const realHashes = new Set();
  const pairs = [];
  for (const rel of rels) {
    if (rel.endsWith(".env.keys")) {
      for (const key of Object.values(keysOf(join(real, rel)))) realHashes.add(sha(key));
      continue;
    }
    if (!existsSync(join(copy, rel))) continue;
    const realValues = dotenvxGet(join(real, rel));
    const copyValues = dotenvxGet(join(copy, rel));
    assert.deepEqual(Object.keys(copyValues), Object.keys(realValues), `${rel}: the copy has the real file's names in order`);
    for (const [name, value] of Object.entries(realValues)) if (value && !name.startsWith("DOTENV_PUBLIC_KEY")) realHashes.add(sha(value));
    pairs.push([rel, copyValues, realValues]);
  }
  let compared = 0;
  let kept = 0;
  for (const [rel, values, realValues] of pairs) {
    for (const [name, value] of Object.entries(values)) {
      if (name.startsWith("DOTENV_PUBLIC_KEY")) continue;
      assert.ok(!value.startsWith("encrypted:"), `${rel} ${name} opens with the copy's own key`);
      const kind = kindOf(rel, name);
      if (kind === "empty") assert.ok(value === "", `${rel} ${name} is empty`);
      if (kind === "url") assert.ok(value === "" || /^https?:\/\/[^@/?#]+(\/[^?#]*)?$/.test(value), `${rel} ${name} is a URL with no login in it`);
      if (kind === "admin") assert.ok(/^convex-[a-z-]+\|[0-9a-f]+$/.test(value), `${rel} ${name} is <deployment>| and hex`);
      if (kind === "pem") assert.ok(isPem(value), `${rel} ${name} is an RSA public key PEM`);
      // A real file no key on this box opens, such as apps/virev-demo/convex/.env, gives no real value to keep or to take a shape from.
      const unread = realValues[name]?.startsWith("encrypted:");
      if (name === "VENT_KEY" && realValues[name] && !unread) assert.ok(shapeOf(value) === shapeOf(realValues[name]), `${rel} ${name} has the real value's shape`);
      if (kind === "public") {
        assert.ok(sha(value) === sha(unread ? "" : realValues[name] ?? ""), `${rel} ${name}, which browsers get, keeps its real value`);
        kept++;
        continue;
      }
      if (kind === "url" || !value) continue;
      assert.ok(!realHashes.has(sha(value)), `${rel} ${name} hashes to no real value`);
      compared++;
    }
  }
  for (const rel of rels.filter(rel => rel.endsWith(".env.keys") && existsSync(join(copy, rel)))) {
    for (const [name, key] of Object.entries(keysOf(join(copy, rel)))) {
      assert.ok(!realHashes.has(sha(key)), `${rel} ${name} is a key of the copy's own`);
      compared++;
    }
  }
  return { compared, kept };
}

test("a fixture checkout's copy gets fresh keys, the same names, empty vendor values and Convex stand-ins, and a second run changes nothing", { skip: noDotenvx }, () => {
  const load = createRequire(join(DOTENVX, "package.json"));
  const keypair = load("./src/lib/helpers/cryptography/localKeypair.js");
  const encrypt = load("./src/lib/helpers/cryptography/encryptValue.js");
  const real = join(home, "Documents", "Github", "app");
  const hex = n => createHash("sha512").update(`${n}`).digest("hex").repeat(2).slice(0, n);
  /** A dotenvx file of the real fixture: its header, comment and variables, each encrypted under the folder's key of that name. */
  const keys = {};
  const dotenvxFile = (rel, vars) => {
    const name = rel.endsWith(".staging") ? "_STAGING" : "";
    const dir = dirname(rel);
    keys[dir] ??= {};
    keys[dir][name] ??= keypair();
    const { publicKey } = keys[dir][name];
    const lines = ["#/-------------------[DOTENV_PUBLIC_KEY]--------------------/", `DOTENV_PUBLIC_KEY${name}="${publicKey}"`, "", "# shared", ...Object.entries(vars).map(([key, value]) => `${key}=${encrypt(value, publicKey)}`), ""];
    mkdirSync(join(real, dir), { recursive: true });
    writeFileSync(join(real, rel), lines.join("\n"));
  };
  dotenvxFile("convex/.env", { CONVEX_WEBHOOK_SECRET: hex(64), VENT_KEY: "vk_real_p551", CONVEX_DEPLOYMENT_SLUG: "convex-prod", PUBLIC_POSTHOG_KEY: "phc_p551" });
  dotenvxFile("convex/.env.staging", { CONVEX_WEBHOOK_SECRET: hex(63), VENT_KEY: "vk_real_staging_p551" });
  dotenvxFile("apps/ci/.env", { CONVEX_SELF_HOSTED_ADMIN_KEY: `convex-prod|${hex(80)}`, RAILWAY_API_TOKEN: "rw_real_p551" });
  dotenvxFile("apps/ci/.env.staging", { CONVEX_SELF_HOSTED_ADMIN_KEY_STAGING: `convex-staging|${hex(78)}`, VERCEL_TOKEN: "vc_real_p551" });
  const realPem = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }).toString().trim().replace(/\n/g, "");
  dotenvxFile("apps/search/.env", { VENT_URL: "https://vent.virev.ai", VENT_KEY: "vk_AbC123-xyz9", CLERK_JWT_KEY: realPem, CLERK_SECRET_KEY: "sk_live_clerk_p551" });
  dotenvxFile("apps/vent/.env", { RESEND_API_KEY: "re_real_p551", VENT_CONVEX_SITE_URL: "https://convex-site.virev.ai", CONVEX_SELF_HOSTED_ADMIN_KEY: `convex-prod|${hex(80)}` });
  for (const [dir, byName] of Object.entries(keys)) {
    writeFileSync(join(real, dir, ".env.keys"), ["#/------------------!DOTENV_PRIVATE_KEYS!-------------------/", ...Object.entries(byName).map(([name, kp]) => `# .env${name ? name.toLowerCase().replace("_", ".") : ""}\nDOTENV_PRIVATE_KEY${name}=${kp.privateKey}\n`)].join("\n"));
  }
  const oldKey = `convex-prod|${hex(80)}`;
  writeFileSync(join(real, ".env.local"), [
    "# local Convex dev backend", `# old: CONVEX_SELF_HOSTED_ADMIN_KEY=${oldKey.replace("|", "-")}`, "CONVEX_URL=http://127.0.0.1:3210",
    "CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210 # the dev backend", `CONVEX_SELF_HOSTED_ADMIN_KEY="${oldKey}"`, "STRIPE_SECRET_KEY=sk_live_p551 # live", "PUBLIC_PORTAL_REDESIGN=1", "VITE_CLERK_PUBLISHABLE_KEY=\"pk_live_p551\"", "",
  ].join("\n"));
  writeFileSync(join(real, ".env"), `DOTENV_PUBLIC_KEY="${keypair().publicKey}"\nCRAWLER_RUNTIME_MODE=prod\n`);
  writeFileSync(join(real, ".gitignore"), "node_modules\n.env.keys\n.env.local\n/.env\n");
  symlinkSync(join(APP, "node_modules"), join(real, "node_modules"));
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "fixture"]]) execFileSync("git", ["-C", real, ...args]);

  // The copy is a fresh clone, so it has the tracked files under the real keys and none of the untracked ones; the driver also copied the
  // real convex/.env.keys into it, which the script must not keep.
  const copy = join(home, "scratch", "run-p551", "app");
  execFileSync("git", ["clone", "-q", real, copy]);
  writeFileSync(join(copy, "convex", ".env.keys"), readFileSync(join(real, "convex", ".env.keys")));

  const first = run(["--real", real, "--copy", copy]);
  assert.equal(first.status, 0, first.stderr);
  const rels = envFiles(real);
  assert.deepEqual(rels, envFiles(copy), "the copy has every env file the real checkout has");
  const checked = checkAgainstReal(real, copy, rels);
  assert.ok(checked.compared >= 8 && checked.kept === 3, `the check compared ${checked.compared} stand-ins and ${checked.kept} public values`);
  assert.ok(!first.stdout.includes("pk_live_p551") && !first.stdout.includes("phc_p551"), "the script prints no public value either");
  const search = dotenvxGet(join(copy, "apps/search/.env"));
  assert.ok(search.VENT_URL === "https://vent.virev.ai" && search.CLERK_SECRET_KEY === "", "Vent's URL stays and Clerk's secret key is empty");
  assert.ok(search.VENT_KEY !== "vk_AbC123-xyz9" && shapeOf(search.VENT_KEY) === shapeOf("vk_AbC123-xyz9"), "VENT_KEY is new and has the real shape");
  assert.ok(isPem(search.CLERK_JWT_KEY) && search.CLERK_JWT_KEY.length === realPem.length && sha(search.CLERK_JWT_KEY) !== sha(realPem), "CLERK_JWT_KEY is a fresh RSA key in the real form");
  for (const secret of ["vk_real_p551", "vk_AbC123-xyz9", "sk_live_clerk_p551", realPem.slice(40, 80), "rw_real_p551", "re_real_p551", "sk_live_p551", oldKey, oldKey.replace("|", "-"), hex(64)]) {
    assert.ok(!first.stdout.includes(secret) && !first.stderr.includes(secret), "the script prints no real value");
    for (const rel of rels) assert.ok(!readFileSync(join(copy, rel), "utf8").includes(secret), `${rel} holds no real value in clear`);
  }
  const ci = dotenvxGet(join(copy, "apps/ci/.env"));
  assert.ok(ci.CONVEX_SELF_HOSTED_ADMIN_KEY.startsWith("convex-prod|") && ci.CONVEX_SELF_HOSTED_ADMIN_KEY.length === oldKey.length, "the prod admin key is convex-prod| and the real length");
  assert.ok(dotenvxGet(join(copy, "apps/ci/.env.staging")).CONVEX_SELF_HOSTED_ADMIN_KEY_STAGING.startsWith("convex-staging|"), "the staging admin key is convex-staging|");
  const local = dotenvxGet(join(copy, ".env.local"));
  assert.ok(local.CONVEX_URL === "http://127.0.0.1:3210" && local.CONVEX_SELF_HOSTED_URL === "http://127.0.0.1:3210", "the Convex URLs stay as they are");
  assert.ok(local.CONVEX_SELF_HOSTED_ADMIN_KEY.startsWith("convex-prod|") && local.STRIPE_SECRET_KEY === "", "the local admin key is a stand-in and the vendor key is empty");
  const vent = Object.entries(dotenvxGet(join(copy, "apps/vent/.env"))).filter(([name]) => !name.startsWith("DOTENV_PUBLIC_KEY"));
  assert.ok(vent.length === 3 && vent.every(([, value]) => value === ""), "every Vent value is empty");
  assert.match(first.stdout, /commit them into it before the run/, "the script names the tracked files the copy's commit still holds");

  const bytes = () => Object.fromEntries(envFiles(copy).map(rel => [rel, sha(readFileSync(join(copy, rel)))]));
  const before = bytes();
  const second = run(["--real", real, "--copy", copy]);
  assert.equal(second.status, 0, second.stderr);
  assert.doesNotMatch(second.stdout, /^written/m, "a second run writes nothing");
  assert.deepEqual(bytes(), before, "a second run leaves every file as it was");

  const outside = mkdtempSync(join(tmpdir(), "stand-in-keys-outside-"));
  try {
    const refusals = [[real, outside, /is not under ~\/work, ~\/scratch/], [real, real, /is not under/], [join(home, "scratch"), copy, /hold one another/], [copy, copy, /hold one another/]];
    for (const [from, target, why] of refusals) {
      const refused = run(["--real", from, "--copy", target]);
      assert.equal(refused.status, 2, refused.stdout);
      assert.match(refused.stderr, why);
    }
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a copy of the real app checkout gets stand-ins none of which equals a real value", { skip: noDotenvx || !existsSync(join(APP, ".git")) && "no app checkout" }, () => {
  const copy = join(home, "scratch", "run-real", "auto-sns-agent");
  const secret = /(^|\/)\.env(\.[^/]+)?$/;
  const listed = [
    ...execFileSync("git", ["-C", APP, "ls-files"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\n"),
    ...execFileSync("git", ["-C", APP, "ls-files", "-o", "-i", "--exclude-standard", "--", ":(glob)**/.env*"], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\n"),
  ].filter(rel => secret.test(rel) && !rel.split("/").some(part => ["node_modules", ".cache"].includes(part)) && statSync(join(APP, rel)).isFile());
  for (const rel of listed) mkdirSync(join(copy, dirname(rel)), { recursive: true });
  const done = run(["--real", APP, "--copy", copy]);
  assert.equal(done.status, 0, done.stderr.split("\n")[0]);
  const rels = [...new Set(listed)].sort();
  const { compared, kept } = checkAgainstReal(APP, copy, rels);
  assert.ok(compared > 20 && kept > 0, `the check compared ${compared} stand-ins and ${kept} public values`);
});
