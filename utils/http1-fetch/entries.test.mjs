/**
 * Every long-lived Node service of sieun-pi imports http1-fetch.mjs first, and so does every other file that aborts a fetch with a body,
 * so no process of ours sends such a fetch over HTTP/2 (nodejs/node#67363 held pi-host's loop 13 min on 12-01, http1-fetch.mjs).
 *
 * It reads the files of the checkout it sits in, or of one commit when HTTP1_FETCH_REPO and HTTP1_FETCH_SHA name it, which is how
 * scripts/release-apps-chat.mjs, scripts/install-pi-host-box.mjs and scripts/release-chat.mjs run it on the commit they release.
 *
 *   node --test --test-force-exit utils/http1-fetch/entries.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const MODULE = "utils/http1-fetch/http1-fetch.mjs";

/**
 * Each long-lived Node service: the file its unit, plist or container runs, and the folders whose files run in it beyond the entry's import
 * graph. Add a service here when you add its unit.
 */
export const SERVICES = [
  // pi-host.service and com.sieun.pi-host, written by scripts/install-pi-host-box.mjs.
  { name: "pi-host", entry: "packages/pi-host/src/main.ts" },
  // pi-host-relay.service and com.sieun.pi-host-relay (components/prime-relay/agents/install.mjs), from the pi-host release.
  { name: "pi-host-relay", entry: "components/prime-relay/agents/main.ts" },
  // prime-relay.service and com.sieun.prime-relay (components/prime-relay/install.mjs).
  { name: "prime-relay", entry: "components/prime-relay/relay.mjs" },
  // sieun-pi-apps-chat.service on :5184 (deploy/linux/sieun-pi-apps-chat.service, scripts/release-apps-chat.mjs).
  { name: "apps/chat", entry: "apps/chat/server/main.ts" },
  // sieun-pi-chat.service on :5182 and com.sieun.agent-chat (scripts/release-chat.mjs), and sieun-pi-chat-pi.service on :5183 through the
  // components/user-history link of the pi-host release.
  { name: "chat :5182 and :5183", entry: "legacy/prime/user-history/src/chat-service-cli.mjs" },
  // The Komodo container box-sieun-pi-wiki-1 (scripts/release-wiki.mjs). SvelteKit builds src into build/, which server.mjs loads.
  { name: "wiki", entry: "apps/wiki/server.mjs", runs: ["apps/wiki/src/"] },
  // box-sieun-pi-harness-feed-1 and com.sieun.harness-feed (components/harness-feed/install.mjs).
  { name: "harness-feed", entry: "components/harness-feed/feed.ts" },
  // box-sieun-pi-pi-history-1 and com.sieun.pi-history (packages/pi-history/install.mjs).
  { name: "pi-history", entry: "packages/pi-history/src/main.ts" },
];

/** Folders the scan reads: Node code of ours. */
const SCANNED = /^(apps|components|packages|legacy|scripts|skills|utils)\//;
/** Files that run in a browser or are no code of a process: pages, bundles, tests and installed packages. */
const SKIPPED = [
  /(^|\/)node_modules\//, /(^|\/)(test|tests|test-live|__tests__|fixtures)\//, /\.(test|spec)\.[cm]?[jt]s$/, /\.d\.ts$/,
  /^apps\/chat\/web\//, /^legacy\/prime\/user-history\/src\/client\//, /^apps\/desktop\/src-tauri\//, /(^|\/)(dist|build|vendor)\//,
];
const CODE = /\.(ts|mts|cts|mjs|cjs|js)$/;

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const REPO = process.env.HTTP1_FETCH_REPO;
const SHA = process.env.HTTP1_FETCH_SHA;

const git = (args, input) => {
  const result = spawnSync("git", ["-C", REPO ?? root, ...args], { encoding: "utf8", input, maxBuffer: 1 << 30 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
};

/** path -> text of every regular code file the scan reads, from the commit or from the checkout's working tree. */
function readTree() {
  const files = new Map();
  if (REPO && SHA) {
    const listed = git(["ls-tree", "-r", "-z", SHA]).split("\0").filter(Boolean)
      .map(line => { const [meta, path] = line.split("\t"); return { mode: meta.split(" ")[0], object: meta.split(" ")[2], path }; })
      .filter(({ mode, path }) => mode !== "120000" && SCANNED.test(path) && CODE.test(path));
    for (const { object, path } of listed) files.set(path, git(["cat-file", "blob", object]));
    return files;
  }
  for (const path of git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0")) {
    if (!SCANNED.test(path) || !CODE.test(path)) continue;
    try { if (!lstatSync(join(root, path)).isFile()) continue; } catch { continue; }
    files.set(path, readFileSync(join(root, path), "utf8"));
  }
  return files;
}

const files = readTree();
/** The links the scan follows, such as components/user-history -> ../legacy/prime/user-history. */
const LINKS = [["components/user-history/", "legacy/prime/user-history/"]];

/** The repo path a relative specifier of `from` names, with the extensions tsx and Node try, or undefined. */
function resolveSpec(from, spec) {
  if (!spec.startsWith(".")) return undefined;
  let base = normalize(join(dirname(from), spec)).replaceAll("\\", "/");
  for (const [link, target] of LINKS) if (base.startsWith(link)) base = target + base.slice(link.length);
  const tries = [base, `${base}.ts`, `${base}.mjs`, `${base}.js`, `${base}/index.ts`, `${base}/index.mjs`, `${base}/index.js`];
  if (base.endsWith(".js")) tries.push(base.replace(/\.js$/, ".ts"));
  return tries.find(path => files.has(path));
}

/** A whole-line `//` comment goes first, because one may hold a `/*`, as apps/wiki/server.mjs's "/api/agent/*" does. */
const withoutComments = text => text.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^#!.*$/m, "");
/** Each static import or re-export of a value, with its specifier. A type-only import loads nothing. */
const STATIC = /(?:^|[;\n])\s*(import|export)\s+(type\s+)?(?:[\w$*{}\s,]+?\s+from\s+)?["']([^"']+)["']/g;

function staticImports(text) {
  return [...withoutComments(text).matchAll(STATIC)].filter(match => !match[2] && !(match[1] === "export" && !/\bfrom\b/.test(match[0]))).map(match => match[3]);
}

/** The text of the call whose opening paren ends at `open`, up to its matching paren. */
function argsAt(text, open) {
  let depth = 1;
  let at = open;
  while (at < text.length && depth > 0) {
    const char = text[at++];
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth--;
  }
  return text.slice(open, at - 1);
}

function dynamicImports(text) {
  return [...text.matchAll(/\bimport\(/g)].flatMap(match => [...argsAt(text, match.index + match[0].length).matchAll(/["'](\.[^"']+)["']/g)].map(spec => spec[1]));
}

/** Every file a process that starts at `entry` loads through relative imports, static or with a literal path. */
function graph(entry) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length) {
    const path = stack.pop();
    if (seen.has(path) || !files.has(path)) continue;
    seen.add(path);
    const text = files.get(path);
    for (const spec of [...staticImports(text), ...dynamicImports(text)]) {
      const next = resolveSpec(path, spec);
      if (next) stack.push(next);
    }
  }
  return seen;
}

/** The first module `path` imports, as a repo path or the bare specifier. */
function firstImport(path) {
  const spec = staticImports(files.get(path))[0];
  return spec === undefined ? undefined : resolveSpec(path, spec) ?? spec;
}

const line = (text, index) => text.slice(0, index).split("\n").length;

/** Each fetch call of `text` whose options pass a signal and a body, by line. */
export function abortedUploads(text) {
  return [...text.matchAll(/(?<![\w$.])fetch\(/g)]
    .filter(match => { const args = argsAt(text, match.index + match[0].length); return /\bsignal\b/.test(args) && /\bbody\b/.test(args); })
    .map(match => line(text, match.index));
}

const scanned = [...files.keys()].filter(path => !SKIPPED.some(pattern => pattern.test(path)));

test("each service entry imports utils/http1-fetch/http1-fetch.mjs before any other module", () => {
  const wrong = SERVICES.map(({ name, entry }) => {
    if (!files.has(entry)) return `${entry} (${name}) is missing; fix SERVICES in utils/http1-fetch/entries.test.mjs`;
    const first = firstImport(entry);
    return first === MODULE ? null : `${entry} (${name}) imports ${first ?? "nothing"} first; its first import must be "${relative(dirname(entry), MODULE)}"`;
  }).filter(Boolean);
  assert.deepEqual(wrong, [], `\n${wrong.join("\n")}`);
});

test("each file that imports http1-fetch.mjs imports it first", () => {
  const wrong = scanned.filter(path => path !== MODULE && staticImports(files.get(path)).some(spec => resolveSpec(path, spec) === MODULE) && firstImport(path) !== MODULE)
    .map(path => `${path} imports ${firstImport(path)} before ${MODULE}`);
  assert.deepEqual(wrong, [], `\n${wrong.join("\n")}`);
});

test("each fetch that passes a signal and a body runs in a process that imported http1-fetch.mjs", () => {
  const services = SERVICES.filter(({ entry }) => files.has(entry) && firstImport(entry) === MODULE);
  const covered = new Set(services.flatMap(({ entry }) => [...graph(entry)]));
  const runs = services.flatMap(({ runs = [] }) => runs);
  const wrong = scanned.flatMap(path => {
    if (covered.has(path) || runs.some(folder => path.startsWith(folder)) || firstImport(path) === MODULE) return [];
    return abortedUploads(files.get(path)).map(at => `${path}:${at} aborts a fetch with a body, and no service imports it; import "${relative(dirname(path), MODULE)}" first in it`);
  });
  assert.deepEqual(wrong, [], `\n${wrong.join("\n")}`);
});
