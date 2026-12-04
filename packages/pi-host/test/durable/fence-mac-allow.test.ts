/**
 * On macOS a test agent's home is an allow list too (fence.ts `macAllowed`, p551): its sandbox profile closes his home and reads again only
 * the `HOME_ALLOW` paths and the paths every fence keeps. Before, the Mac profile denied a list of his folders, which kept missing some: on
 * 12-03 a survey on Linux found keys in ~/scratch-proj-f, ~/tmp-lim and loose files in his home's root, which no list named.
 * 1. A file in a folder no list names, a loose file in his home's root, his ssh key, Prime's auth.json, another agent's folder and his npm
 *    and Library caches read as nothing, and his home lists nothing.
 * 2. Its toolchains on PATH, ~/.gitconfig, its skills through two links, Playwright's browsers and its home checkout read; its own folder,
 *    its session folder and its own caches take writes, and his home takes none.
 * 3. Each folder above a kept path and each link on the way to one gives its metadata alone, so a realpath passes and no listing does.
 * 4. Its own cache and state folders are named by the variables its tools read, and aside_browser keeps its tab owners in its own
 *    ~/.local/state folder, <agent folder>/.caches/.local/state as on Linux, where his own ~/.local/state stays closed.
 * 5. A connect to a socket in his home is refused.
 * The profile is read here on any box (`sbpl.ts`); a live check on the Mac runs each probe of the job's report.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fenceOf, sandboxProfile } from "../../src/durable/fence.ts";
import { allows } from "./sbpl.ts";
import { ownFolder } from "../../src/durable/own-ledger.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-mac-allow-"));
const home = join(dir, "home");
// A macOS fence makes its TMPDIR and kernel socket folder in the fence folder (fence.ts `fenceDir`), here the test's own.
process.env.XDG_RUNTIME_DIR = dir;
const file = (path: string, text = "x") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};

const SECRETS = [
  join("random-proj", "notes.txt"), "scratch_agentauth.txt", join(".ssh", "id_ed25519"), join(".prime", "agent", "auth.json"),
  join(".prime", "agent", "harness", "harness_state.json"), join(".pi", "agent", "agents", "other", "working-memory.md"),
  join(".npm", "_cacache", "index"), join("Library", "Caches", "Google", "Chrome", "cache"), join("Library", "Application Support", "Code", "token.json"),
  join(".local", "share", "sieun-pi-runtime", "rel-1", "apps", "chat", "notes.md"),
].map(path => file(join(home, path)));
const release = join(home, ".local", "share", "sieun-pi-runtime", "rel-1");
file(join(release, "install-manifest.json"), "{}");
const SKILL = file(join(release, "skills", "board", "SKILL.md"));
symlinkSync("rel-1", join(home, ".local", "share", "sieun-pi-runtime", "current"));
mkdirSync(join(home, ".prime", "agent", "skills"), { recursive: true });
symlinkSync(join(home, ".local", "share", "sieun-pi-runtime", "current", "skills", "board"), join(home, ".prime", "agent", "skills", "board"));
const NODE = file(join(home, ".nvm", "versions", "node", "v24.1.0", "bin", "node"));
const TOOL = file(join(home, ".local", "bin", "rg"));
/** A command of ~/.local/bin the allow list leaves out, though ~/.local/bin is on PATH (fence.ts `LOCAL_BIN`). */
const GH = file(join(home, ".local", "bin", "gh"));
const GITCONFIG = file(join(home, ".gitconfig"));
const BROWSER = file(join(home, "Library", "Caches", "ms-playwright", "chromium-1200", "chrome"));
const app = join(home, "Documents", "Github", "app");
const APP_FILE = file(join(app, "src", "index.ts"));
const SOCKET = file(join(home, ".local", "state", "pi-host", "host.sock"));
const agentDir = join(home, ".pi", "agent", "agents", "mac-allow");
const session = join(home, ".prime", "agent", "pi-host", "durable", "session-artifacts", "own-1");
mkdirSync(session, { recursive: true });

const path0 = process.env.PATH;
process.env.PATH = [dirname(NODE), dirname(TOOL), "/usr/bin", "/bin"].join(":");
const fence = fenceOf({ agent: "ag_mac-allow", dir: agentDir }, { cwd: app, sessionDir: session }, home, "darwin", [], []);
process.env.PATH = path0;
const profile = sandboxProfile(fence);
const reads = (path: string) => allows(profile, "file-read-data", path);
const writes = (path: string) => allows(profile, "file-write-create", path);
const stats = (path: string) => allows(profile, "file-read-metadata", path);

after(() => rmSync(dir, { recursive: true, force: true }));

test("a macOS test agent reads nothing of his home outside the allow list, and his home lists nothing", () => {
  for (const path of SECRETS) {
    assert.ok(!reads(path) && !stats(path), `${path} reads under ${profile}`);
    assert.ok(!writes(path), `${path} takes a write`);
  }
  for (const folder of [home, join(home, "Library"), join(home, ".prime", "agent"), join(home, ".pi", "agent", "agents"), join(home, "Documents", "Github")]) {
    assert.ok(!reads(folder), `${folder} lists its entries`);
  }
  assert.ok(!writes(join(home, "new-file")) && !writes(join(home, ".npm", "new")) && !writes(join(home, "Library", "Caches", "new")));
});

test("its toolchains, settings, skills, browsers and home checkout read, and its own folders take writes", () => {
  for (const path of [NODE, TOOL, GITCONFIG, SKILL, BROWSER, APP_FILE, join(session, "out.txt")]) assert.ok(reads(path), `${path} does not read`);
  for (const path of [NODE, GITCONFIG, SKILL, BROWSER]) assert.ok(!writes(path), `${path} takes a write`);
  assert.ok(!reads(GH), `${GH} reads`);
  for (const path of [join(agentDir, "notes.md"), join(session, "out.txt")]) assert.ok(writes(path), `${path} takes no write`);
});

test("each folder above a kept path and each link on the way gives its metadata alone", () => {
  const links = [join(home, ".prime", "agent", "skills", "board"), join(home, ".local", "share", "sieun-pi-runtime", "current")];
  for (const path of [home, join(home, ".nvm"), join(home, ".prime"), join(home, ".prime", "agent", "skills"), ...links]) {
    assert.ok(stats(path), `${path} gives no metadata`);
  }
});

test("its own cache and state folders are named by the variables its tools read, and take writes", () => {
  const vars = fence.vars ?? {};
  for (const name of ["XDG_CACHE_HOME", "npm_config_cache", "PIP_CACHE_DIR", "XDG_STATE_HOME", "ASIDE_BROWSER_STATE"]) {
    const at = vars[name];
    assert.ok(at && at.startsWith(`${ownFolder(agentDir)}/`) && existsSync(at), `${name}=${at}`);
    assert.ok(writes(join(at, "entry")), `${name} takes no write`);
  }
});

test("aside_browser keeps its tab owners in the agent's own ~/.local/state folder, as on Linux, and his stays closed", () => {
  const run = spawnSync("python3", ["-c", "import aside_browser; print(aside_browser._registry_path('k'))"], {
    encoding: "utf8", env: { ...process.env, ...fence.vars, HOME: home, PYTHONPATH: join(import.meta.dirname, "../../../../skills/aside-browser/src") },
  });
  const registry = run.stdout.trim();
  assert.ok(registry.startsWith(`${join(ownFolder(agentDir), ".caches", ".local", "state")}/`), `${registry} ${run.stderr}`);
  assert.ok(writes(registry), `${registry} takes no write under ${profile}`);
  for (const path of [join(home, ".local", "state", "aside-browser", "owners", "k.json"), SOCKET]) assert.ok(!writes(path) && !reads(path), path);
});

test("a connect to a socket in his home is refused", () => {
  assert.ok(!allows(profile, "network-outbound", SOCKET), profile);
});
