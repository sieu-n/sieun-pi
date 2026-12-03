#!/usr/bin/env node
/**
 * Stand-in key files for a blind run's checkout copy (p551).
 *
 * Usage: node scripts/blind/stand-in-keys.mjs --real <checkout> --copy <copy>
 *
 * A test agent's fence hides every .env, .dev.vars and *.secret file of a checkout. Inside a copy that holds the real checkout's
 * tracked dotenvx files, that showed: `git status` listed them as changed and scripts/repo/convex/call.mjs said MISSING_KEY. This
 * script gives the copy key files of its own, which the fence shows when the driver's overlay pair says `standIns: true`:
 * 1. every dotenvx file the real checkout tracks, every untracked secret env file it has, and every such file already in the copy is
 *    written in the copy with the same variable names in the same order and the same lines around them, encrypted where the real
 *    file is encrypted, under a fresh keypair per folder and key name made with the copy's dotenvx (or the real checkout's kept one);
 * 2. each folder's .env.keys holds those private keys under the names the real .env.keys has;
 * 3. the values follow `standIn`: our Convex admin keys get `<deployment>|` and random hex, other CONVEX_ values random ones of the
 *    same shape, a Convex URL and a PUBLIC_, VITE_ or NEXT_PUBLIC_ value, which browsers get anyway, stay as they are, and every other
 *    variable is empty, so no vendor gets a call with a key from here. Our Vent's VENT_URL stays too, VENT_KEY gets random characters of
 *    its shape, CLERK_JWT_KEY a fresh RSA public key PEM, and CLERK_SECRET_KEY stays empty.
 *
 * A set run without refuseHosts sends the stand-in VENT_KEY to our Vent; vent.virev.ai and staging-vent are in the prompt job's refuse list.
 * A folder of the real checkout's files that the copy lacks is skipped. A file that already holds such values under the copy's own
 * keys is left as it is, so a second run changes nothing.
 *
 * Run it before the copy's commit (make-home.py: after the copy of the fixture, before `git add -A`), so the commit holds the
 * stand-ins and `git status` is clean. On a copy that already has its commit, the tracked files read as changed until the driver
 * folds them into that commit; the script names them.
 *
 * It prints each file's path and what it did, never a value.
 */
import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, randomBytes, randomInt } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

/** fence.ts SECRET_FILE and EXAMPLE: the names a test agent's fence hides. */
const SECRET_FILE = /^(\.env(\..+)?|\.dev\.vars|.+\.secret)$/;
const EXAMPLE = /\.(example|sample|template)$/;
const KEYS = ".env.keys";
const CHECKOUT_ROOTS = ["/drive2/sieun/checkouts"];
const SKIPPED = ["node_modules", ".git", ".cache"];
const isSecret = name => SECRET_FILE.test(name) && !EXAMPLE.test(name) && name !== KEYS;

/** Variables our Convex deployments answer at, kept as they are when they hold a plain URL. */
const CONVEX_URLS = new Set(["CONVEX_URL", "CONVEX_SITE_URL", "CONVEX_SELF_HOSTED_URL", "PUBLIC_CONVEX_URL", "PUBLIC_CONVEX_SITE_URL", "VITE_CONVEX_URL"]);
/** The admin key of a self-hosted Convex backend, which call.mjs checks starts with `<deployment>|`. */
const ADMIN_KEY = /^CONVEX_SELF_HOSTED_ADMIN_KEY(_STAGING)?$/;
/** Our Vent: its URL stays, and its caller key gets random characters, so a call reaches Vent and Vent refuses the key. */
const VENT_URL = "VENT_URL";
const VENT_KEY = "VENT_KEY";
/** Clerk's JWT verification key, a public key PEM, which gets a fresh one so a session token check runs and fails. */
const PEM_KEY = "CLERK_JWT_KEY";
/** Folders whose every variable is a vendor's: Vent holds the vendor keys our apps call through. */
const VENDOR_FOLDERS = ["apps/vent"];
/**
 * Variables a framework ships to every browser, which keep their real value: with them empty, PUBLIC_PORTAL_REDESIGN was unset and the
 * portal's dev server sent / to the legacy landing, and Clerk had no publishable key.
 */
const BROWSER = /^(PUBLIC_|VITE_|NEXT_PUBLIC_)/;
const DEFAULT_RANDOM = 32;
const DEFAULT_ADMIN_TAIL = 80;

/**
 * The stand-in kind of one variable of the file at `rel`: `admin` and `random` get random values, `url` keeps a plain URL, `public`
 * keeps the real value, and `empty` is everything else.
 */
export function kindOf(rel, name) {
  if (VENDOR_FOLDERS.some(folder => rel === folder || rel.startsWith(`${folder}/`))) return "empty";
  if (ADMIN_KEY.test(name)) return "admin";
  if (CONVEX_URLS.has(name) || name === VENT_URL) return "url";
  if (name === PEM_KEY) return "pem";
  if (BROWSER.test(name)) return "public";
  if (name.startsWith("CONVEX_") || name === VENT_KEY) return "random";
  return "empty";
}

/** A random string of `like`'s shape: hex stays hex, else each digit, lower and upper letter is redrawn and the rest kept. */
export function shaped(like) {
  if (/^[0-9a-f]+$/.test(like)) return randomBytes(Math.ceil(like.length / 2)).toString("hex").slice(0, like.length);
  if (/^[0-9A-F]+$/.test(like)) return randomBytes(Math.ceil(like.length / 2)).toString("hex").slice(0, like.length).toUpperCase();
  const pick = set => set[randomInt(set.length)];
  return [...like].map(c => /[0-9]/.test(c) ? pick("0123456789") : /[a-z]/.test(c) ? pick("abcdefghijklmnopqrstuvwxyz") : /[A-Z]/.test(c) ? pick("ABCDEFGHIJKLMNOPQRSTUVWXYZ") : c).join("");
}

/** The URL `value` holds when it is a plain http(s) URL with no login, query or fragment in it; else empty. */
function plainUrl(value) {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash ? value : "";
  } catch {
    return "";
  }
}

const adminPrefix = (name, real) => {
  const head = real?.includes("|") ? real.slice(0, real.indexOf("|")) : "";
  return /^[a-z0-9-]+$/.test(head) ? head : name.endsWith("_STAGING") ? "convex-staging" : "convex-prod";
};

/** Whether `value` is an RSA public key PEM, with line breaks, \n escapes or none between its parts. */
export function isPem(value) {
  try {
    const lines = value.replace(/\\n/g, "\n").replace(/(-----BEGIN [A-Z ]+-----)(?!\n)/, "$1\n").replace(/([^\n])(-----END )/, "$1\n$2");
    return createPublicKey(lines).asymmetricKeyType === "rsa";
  } catch {
    return false;
  }
}

/** A new stand-in for one variable, given the real value when the real checkout's keys read it. */
export function standIn(rel, name, real) {
  const kind = kindOf(rel, name);
  if (kind === "url") return plainUrl(real ?? "");
  if (kind === "public") return real ?? "";
  if (kind === "pem") {
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }).toString().trimEnd();
    // As the real value holds it: with line breaks, one line with \n escapes, or one line with none, as the app's files hold it.
    if (real?.includes("\n")) return pem;
    return pem.replace(/\n/g, real === undefined || real.includes("\\n") ? "\\n" : "");
  }
  if (kind === "admin") {
    const tail = real?.includes("|") ? real.slice(real.indexOf("|") + 1) : "0".repeat(DEFAULT_ADMIN_TAIL);
    return `${adminPrefix(name, real)}|${shaped(tail || "0".repeat(DEFAULT_ADMIN_TAIL))}`;
  }
  if (kind === "random") return shaped(real || "0".repeat(DEFAULT_RANDOM));
  return "";
}

/** Whether `value` is a stand-in `standIn` could have made for this variable: a second run keeps it. */
function fits(rel, name, value, real) {
  const kind = kindOf(rel, name);
  if (kind === "empty") return value === "";
  if (kind === "url") return value === plainUrl(real ?? "");
  if (kind === "public") return value === (real ?? "");
  if (kind === "pem") return value !== real && isPem(value);
  if (value === real || !value) return false;
  if (kind === "admin") return new RegExp(`^${adminPrefix(name, real)}\\|`).test(value);
  return value.length === (real || "0".repeat(DEFAULT_RANDOM)).length;
}

// ---- env files as lines --------------------------------------------------------------------------------------------------------

const VAR = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.]*)(\s*=[ \t]*)(.*)$/;
const PUBLIC = /^DOTENV_PUBLIC_KEY(_[A-Za-z0-9_]+)?$/;

/**
 * The lines of an env file: a variable with its quote, raw value and what follows it on the line, or any other line. A quoted value
 * that runs over several lines is one entry.
 */
export function parseEnv(text) {
  const lines = text.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = VAR.exec(lines[i]);
    if (!m) {
      out.push({ raw: lines[i] });
      continue;
    }
    const [, lead, name, eq, rest] = m;
    const quote = /^["'`]/.test(rest) ? rest[0] : "";
    if (!quote) {
      // As dotenv reads it: an unquoted value ends where a comment starts, and `KEY= # note` is empty.
      const cut = rest.startsWith("#") ? 0 : rest.search(/\s#/);
      const value = (cut < 0 ? rest : rest.slice(0, cut)).trimEnd();
      out.push({ lead, name, eq, quote, value, tail: rest.slice(value.length) });
      continue;
    }
    let body = rest.slice(1);
    let end = body.indexOf(quote);
    while (end < 0 && i + 1 < lines.length) {
      body += `\n${lines[++i]}`;
      end = body.indexOf(quote);
    }
    out.push({ lead, name, eq, quote, value: end < 0 ? body : body.slice(0, end), tail: end < 0 ? "" : body.slice(end + 1) });
  }
  return out;
}

const render = entries => entries.map(e => "raw" in e ? e.raw : `${e.lead}${e.name}${e.eq}${e.quote}${e.value}${e.quote}${e.tail}`).join("\n");
const vars = entries => entries.filter(e => !("raw" in e));
const isEncrypted = value => value.startsWith("encrypted:");
const bytes = value => Buffer.from(value.slice("encrypted:".length), "base64").length;

/** A comment line of an untracked file with every long token in it redrawn, since such a line can hold an old key. */
const scrubbed = raw => raw.replace(/[A-Za-z0-9+/=_|.-]{24,}/g, token => (token.match(/[A-Za-z0-9]/g) ?? []).length >= 16 ? shaped(token) : token);

// ---- dotenvx -------------------------------------------------------------------------------------------------------------------

/** The dotenvx package of the copy, or of the real checkout when the copy keeps its node_modules; its own key and cipher code. */
function dotenvxOf(...roots) {
  for (const root of roots) {
    const pkg = join(root, "node_modules", "@dotenvx", "dotenvx", "package.json");
    if (!existsSync(pkg)) continue;
    const load = createRequire(pkg);
    const crypto = "./src/lib/helpers/cryptography/";
    return { keypair: load(`${crypto}localKeypair.js`), encrypt: load(`${crypto}encryptValue.js`), decrypt: load(`${crypto}decryptKeyValue.js`), at: dirname(pkg) };
  }
  throw new Error(`stand-in-keys: no node_modules/@dotenvx/dotenvx in ${roots.join(" or ")}; install the copy's packages or keep the real checkout's.`);
}

// ---- the files ---------------------------------------------------------------------------------------------------------------

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 });
const isRepo = dir => existsSync(join(dir, ".git"));
const segmentsOk = rel => !rel.split("/").some(part => SKIPPED.includes(part));

/** The real checkout's secret files git tracks, and the untracked ones it ignores, relative to it. */
function realFiles(real) {
  if (!isRepo(real)) return { tracked: [], untracked: walk(real).filter(rel => basename(rel) !== KEYS), keys: walk(real, true) };
  const split = text => text.split("\0").filter(Boolean);
  const tracked = split(git(real, "ls-files", "-z")).filter(rel => isSecret(basename(rel)) && segmentsOk(rel));
  const ignored = split(git(real, "ls-files", "-z", "-o", "-i", "--exclude-standard", "--", ":(glob)**/.env*", ":(glob)**/.dev.vars", ":(glob)**/*.secret"))
    .filter(segmentsOk);
  return { tracked, untracked: ignored.filter(rel => isSecret(basename(rel))), keys: ignored.filter(rel => basename(rel) === KEYS) };
}

/** Secret files under `root` to depth 6 without node_modules, .git and .cache, as the fence walks them; with `keys`, .env.keys alone. */
function walk(root, keys = false) {
  const out = [];
  const visit = (dir, depth) => {
    let names;
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of names) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 6 && !SKIPPED.includes(entry.name)) visit(path, depth + 1);
      } else if (entry.isFile() && (keys ? entry.name === KEYS : isSecret(entry.name))) out.push(relative(root, path).split(sep).join("/"));
    }
  };
  visit(root, 0);
  return out;
}

const read = path => existsSync(path) ? readFileSync(path, "utf8") : undefined;
const isDir = path => existsSync(path) && statSync(path).isDirectory();

/** The private keys an .env.keys file holds, by name. */
const keysIn = text => new Map(text === undefined ? [] : vars(parseEnv(text)).map(e => [e.name, e.value]));

/** The real values of one real file, decrypted in this process with the real folder's keys; a value no key opens is left out. */
function realValues(dx, real, rel) {
  const text = read(join(real, rel));
  const out = new Map();
  if (text === undefined) return out;
  const keys = keysIn(read(join(real, dirname(rel), KEYS)));
  const entries = vars(parseEnv(text));
  const privateName = (entries.find(e => PUBLIC.test(e.name))?.name ?? "DOTENV_PUBLIC_KEY").replace("PUBLIC", "PRIVATE");
  // Only the variables whose stand-in takes a shape or a URL from the real value; an empty stand-in needs none.
  for (const e of entries) {
    if (PUBLIC.test(e.name) || kindOf(rel, e.name) === "empty") continue;
    if (!isEncrypted(e.value)) out.set(e.name, e.value);
    else {
      try {
        out.set(e.name, dx.decrypt(e.name, e.value, privateName, keys.get(privateName) ?? ""));
      } catch {
        // No real key opens it, so its shape falls back to the default.
      }
    }
  }
  return out;
}

/** Parses argv into `{ real, copy }`, both real paths, or throws a line that says what is wrong. */
export function parseArgs(argv, home = homedir()) {
  const at = flag => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const real = at("--real");
  const copy = at("--copy");
  if (!real || !copy) throw new Error("usage: node scripts/blind/stand-in-keys.mjs --real <checkout> --copy <copy>");
  for (const dir of [real, copy]) if (!isDir(dir)) throw new Error(`stand-in-keys: ${dir} is no folder.`);
  const r = realpathSync(real);
  const c = realpathSync(copy);
  const inside = (path, root) => path === root || path.startsWith(root + sep);
  // The folders a fence takes a copy from (pi-host fence.ts `copyRefusal`), with /drive2/sieun/checkouts as fence.ts CHECKOUT_ROOTS.
  const roots = [...["work", "scratch"].map(name => join(home, name)), ...CHECKOUT_ROOTS].filter(isDir).map(path => realpathSync(path));
  if (!roots.some(root => inside(c, root) && c !== root)) throw new Error(`stand-in-keys: the copy ${copy} is not under ~/work, ~/scratch or ${CHECKOUT_ROOTS.join(" or ")}.`);
  if (inside(c, r) || inside(r, c)) throw new Error(`stand-in-keys: the copy ${copy} and the checkout ${real} hold one another.`);
  return { real: r, copy: c };
}

/**
 * Writes the stand-ins into `copy` and returns what it did per file: `written`, `kept` or `skipped` with why. It never returns a
 * value.
 */
export function standIns({ real, copy }) {
  const dx = dotenvxOf(copy, real);
  const fromReal = realFiles(real);
  const tracked = new Set(fromReal.tracked);
  const targets = [...new Set([...fromReal.tracked, ...fromReal.untracked, ...walk(copy)])].sort();
  const realKeys = new Set(fromReal.keys.flatMap(rel => [...keysIn(read(join(real, rel))).values()]));
  const report = [];
  const folders = new Map();
  const folderOf = dir => {
    if (!folders.has(dir)) {
      // The copy's own keys, unless a key is one of the real checkout's, as after a copy of the whole checkout.
      const own = keysIn(read(join(copy, dir, KEYS)));
      folders.set(dir, { keys: new Map([...own].filter(([, key]) => key && !realKeys.has(key))), changed: [...own].some(([, key]) => realKeys.has(key)), needed: false });
    }
    return folders.get(dir);
  };
  for (const rel of targets) {
    const dir = dirname(rel);
    if (!isDir(join(copy, dir))) {
      report.push({ rel, did: "skipped", why: "the copy has no such folder" });
      continue;
    }
    const shapeText = read(join(real, rel)) ?? read(join(copy, rel));
    const shape = parseEnv(shapeText);
    if (!vars(shape).length) {
      const there = existsSync(join(copy, rel));
      if (!there) writeFileSync(join(copy, rel), render(shape.map(e => ({ raw: scrubbed(e.raw) }))), { mode: 0o600 });
      report.push({ rel, did: there ? "kept" : "written" });
      continue;
    }
    const folder = folderOf(dir);
    const reals = realValues(dx, real, rel);
    const publicName = vars(shape).find(e => PUBLIC.test(e.name))?.name;
    const privateName = publicName?.replace("PUBLIC", "PRIVATE");
    const encrypts = vars(shape).some(e => !PUBLIC.test(e.name) && isEncrypted(e.value));
    if (privateName && encrypts) {
      folder.needed = true;
      if (!folder.keys.has(privateName)) {
        folder.keys.set(privateName, dx.keypair().privateKey);
        folder.changed = true;
      }
    }
    const key = privateName ? folder.keys.get(privateName) : undefined;
    const publicKey = key ? dx.keypair(key).publicKey : undefined;
    const realPublic = vars(parseEnv(read(join(real, rel)) ?? "")).find(e => PUBLIC.test(e.name))?.value;
    if (!folder.changed && done(dx, rel, read(join(copy, rel)), shape, { privateName, key, publicKey, reals, realPublic })) {
      report.push({ rel, did: "kept" });
      continue;
    }
    const lines = shape.map(e => {
      if ("raw" in e) return { raw: tracked.has(rel) ? e.raw : scrubbed(e.raw) };
      if (!tracked.has(rel)) e = { ...e, tail: scrubbed(e.tail) };
      if (PUBLIC.test(e.name)) return { ...e, value: publicKey ?? dx.keypair().publicKey };
      const value = standIn(rel, e.name, reals.get(e.name));
      if (isEncrypted(e.value) && publicKey) return { ...e, quote: e.quote === "'" ? "\"" : e.quote, value: dx.encrypt(value, publicKey) };
      return { ...e, quote: e.quote || (/[\s#"']/.test(value) ? "\"" : ""), value: e.quote === "\"" ? value.replace(/\n/g, "\\n") : value };
    });
    writeFileSync(join(copy, rel), render(lines), { mode: 0o600 });
    report.push({ rel, did: "written" });
  }
  for (const rel of fromReal.keys) if (isDir(join(copy, dirname(rel)))) folderOf(dirname(rel)).needed = true;
  for (const [dir, folder] of folders) {
    if (!folder.needed && !existsSync(join(copy, dir, KEYS))) continue;
    const rel = dir === "." ? KEYS : `${dir}/${KEYS}`;
    const realText = read(join(real, rel));
    // The names the real .env.keys holds, each with a key of the copy's, then any other name a file needs.
    const shape = realText ? parseEnv(realText) : [];
    for (const e of vars(shape)) if (!folder.keys.has(e.name)) folder.keys.set(e.name, dx.keypair().privateKey);
    const named = new Set(vars(shape).map(e => e.name));
    const extra = [...folder.keys].filter(([name]) => !named.has(name));
    const header = realText ? [] : ["#/------------------!DOTENV_PRIVATE_KEYS!-------------------/", "#/ private decryption keys. DO NOT commit to source control /", "#/     [how it works](https://dotenvx.com/encryption)       /", "#/----------------------------------------------------------/", ""];
    const body = shape.map(e => "raw" in e ? { raw: scrubbed(e.raw) } : { ...e, value: folder.keys.get(e.name) });
    const text = [render([...header.map(raw => ({ raw })), ...body]).replace(/\n*$/, ""), ...extra.map(([name, key]) => `\n${name}=${key}`)].join("\n") + "\n";
    const before = read(join(copy, rel));
    const same = before !== undefined && [...keysIn(before)].length === folder.keys.size && [...folder.keys].every(([name, key]) => keysIn(before).get(name) === key);
    if (same) {
      report.push({ rel, did: "kept" });
      continue;
    }
    writeFileSync(join(copy, rel), text, { mode: 0o600 });
    report.push({ rel, did: "written" });
  }
  return report;
}

/** Whether the copy's file at `rel` already holds stand-ins under the copy's key: the same names in order, each value fitting. */
function done(dx, rel, text, shape, { privateName, key, publicKey, reals, realPublic }) {
  if (text === undefined) return false;
  const have = vars(parseEnv(text));
  const want = vars(shape);
  if (have.length !== want.length || have.some((e, i) => e.name !== want[i].name)) return false;
  // One cipher run takes about 70 ms, so past the first value that opens under the copy's key, an empty stand-in is told by its length.
  const emptyBytes = publicKey && bytes(dx.encrypt("", publicKey));
  let opened = false;
  return have.every((e, i) => {
    if (PUBLIC.test(e.name)) return publicKey ? e.value === publicKey : e.value !== realPublic;
    if (isEncrypted(e.value) !== isEncrypted(want[i].value)) return false;
    let value = e.value;
    if (isEncrypted(value) && opened && kindOf(rel, e.name) === "empty") return bytes(value) === emptyBytes;
    if (isEncrypted(value)) {
      opened = true;
      try {
        value = dx.decrypt(e.name, value, privateName, key ?? "");
      } catch {
        return false;
      }
    }
    return fits(rel, e.name, value, reals.get(e.name));
  });
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  const report = standIns(args);
  for (const { rel, did, why } of report) console.log(`${did.padEnd(7)} ${rel}${why ? ` (${why})` : ""}`);
  if (isRepo(args.copy)) {
    let changed = [];
    try {
      changed = git(args.copy, "status", "--porcelain", "--untracked-files=no").split("\n").map(line => line.slice(3)).filter(rel => rel && isSecret(basename(rel)));
    } catch {
      // A copy with no commit yet has nothing to compare.
    }
    if (changed.length) console.log(`The copy's commit still holds the real files for ${changed.length} tracked paths; commit them into it before the run: ${changed.join(", ")}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
