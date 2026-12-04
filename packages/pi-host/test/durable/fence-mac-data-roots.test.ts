/**
 * On macOS a test agent reads as absent the folders outside his home that hold his data, its data roots there (fence.ts `macDataRoots`,
 * p551). A survey of his Mac on 12-04 found the Prime daemon's socket, Chrome's and Aside's SingletonSockets, aside-box logs and tool
 * spills in his per-user temp folder, an ssh control socket to another host in /tmp, his Postgres data in Homebrew's var, and 46 of his
 * 444 preference files naming a token, a password or a key, which `defaults read` printed through cfprefsd with his home closed.
 * 1. A file in each data root reads as nothing, each root lists nothing, and a connect to a socket in one is refused.
 * 2. Its own TMPDIR and kernel socket folder take writes.
 * 3. Its profile refuses his preferences and his clipboard, and lets xcrun keep its cache in his temp folder, the one file there it writes.
 * 4. `macDataRoots` names his per-user folder from a /var/folders temp folder, /tmp and Homebrew's var.
 * The profile is read here on any box (`sbpl.ts`).
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fenceOf, fenceVars, fencedRelaySocket, macDataRoots, realOf, sandboxProfile } from "../../src/durable/fence.ts";
import { allows } from "./sbpl.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-mac-roots-"));
const home = join(dir, "home");
// A macOS fence makes its TMPDIR and kernel socket folder in the fence folder (fence.ts `fenceDir`), here the test's own.
process.env.XDG_RUNTIME_DIR = dir;
const file = (path: string, text = "x") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const user = join(dir, "var-folders", "xr", "abc");
const slash = join(dir, "private-tmp");
const brew = join(dir, "brew-var");
const PLANTED = [join(user, "T", "aside-box-1.log"), join(user, "C", "com.anthropic.claudefordesktop", "cache"), join(slash, "d7c.jsonl"), join(brew, "postgresql@18", "PG_VERSION")].map(path => file(path));
const SOCKETS = [file(join(user, "T", "prime-agent-501", "daemon.sock")), file(join(slash, "devstack-sync-root@host"))];
const app = join(home, "Documents", "Github", "app");
file(join(app, "src", "index.ts"));
const agent = { agent: "ag_mac-roots", dir: join(home, ".pi", "agent", "agents", "mac-roots") };
const fence = fenceOf(agent, { cwd: app }, home, "darwin", [], [user, slash, brew]);
const profile = sandboxProfile(fence);

after(() => rmSync(dir, { recursive: true, force: true }));

test("a file in each of his data roots outside home reads as nothing, no root lists, and no socket there connects", () => {
  for (const path of PLANTED) assert.ok(!allows(profile, "file-read-data", path) && !allows(profile, "file-write-create", path), `${path} under ${profile}`);
  for (const root of [user, join(user, "T"), slash, brew]) assert.ok(!allows(profile, "file-read-data", root), `${root} lists`);
  for (const path of SOCKETS) assert.ok(!allows(profile, "network-outbound", path), `${path} connects`);
});

test("its own TMPDIR and kernel socket folder take writes", () => {
  const tmp = fenceVars(fence, "darwin").set.TMPDIR;
  assert.ok(tmp, JSON.stringify(fenceVars(fence, "darwin")));
  for (const path of [join(tmp, "x"), join(dirname(fencedRelaySocket(agent.agent, "s")), "s.sock")]) {
    assert.ok(allows(profile, "file-write-create", realOf(path)) && allows(profile, "file-read-data", realOf(path)), `${path} under ${profile}`);
  }
});

test("its profile refuses his preferences and clipboard, and xcrun's cache is the one file it writes in his temp folder", () => {
  for (const op of ["user-preference-read", "user-preference-write"]) assert.ok(!allows(profile, op, "com.tinyapp.TablePlus"), op);
  assert.match(profile, /\(deny mach-lookup \(global-name "com\.apple\.pasteboard\.1"\)\)/);
  const own = realOf(tmpdir());
  const withTmp = sandboxProfile(fenceOf({ agent: "ag_mac-xcrun", dir: join(home, ".pi", "agent", "agents", "mac-xcrun") }, { cwd: app }, home, "darwin", [], [own]));
  assert.ok(allows(withTmp, "file-write-create", join(own, "xcrun_db-AbC123")) && allows(withTmp, "file-read-data", join(own, "xcrun_db")), withTmp);
  assert.ok(!allows(withTmp, "file-read-data", join(own, "aside-box-1.log")), withTmp);
});

test("his data roots on a Mac are his per-user folder, /tmp and Homebrew's var", () => {
  assert.deepEqual(macDataRoots("/var/folders/xr/abc/T/"), ["/var/folders/xr/abc", "/private/tmp", "/opt/homebrew/var"]);
  assert.deepEqual(macDataRoots("/tmp"), ["/private/tmp", "/opt/homebrew/var"]);
});
