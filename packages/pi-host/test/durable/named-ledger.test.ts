/**
 * A test agent whose driver named a corrections ledger (`agent.ref` `corrections`, fence.ts `NamedLedger`) reads that ledger wherever it
 * reads the owner's, through its own copy of it (own-ledger.ts), and a test agent with none reads its own copy of the owner's:
 * 1. The corrections block of its prompt, for a work root, a comm root, a job thread's root and a job.
 * 2. A shell command and `board.corrections()` in its fence on Linux, at the owner's ledger path, and pi-host's read tool there.
 * 3. On macOS its fence hides the owner's ledger and names the file in CORRECTIONS_LEDGER, which `board.corrections()` reads.
 * prime-sync's checkout of every correction is hidden in both. A real agent's ref with a file reads as no ref, and a fence whose named file
 * is missing does not start.
 * On 12-03 a builder run's `board.corrections("c281")` gave it the rule its ask replays, with its room, post id and the owner's words.
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/named-ledger.test.ts
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { parseAgentRef, type AgentRef } from "../../src/durable/agent-profile.ts";
import { conversationPromptInput, primePromptParts } from "../../src/durable/prime-prompt.ts";
import { FencedEnv, fenceArgv, fenceOf } from "../../src/durable/test-fence.ts";
import { sandboxProfile } from "../../src/durable/fence.ts";
import { ownLedgerPath } from "../../src/durable/own-ledger.ts";
import { allows } from "./sbpl.ts";

/** The board skill in the checkout, on pi-host's PYTHONPATH here, which a fence shows read-only (fence.ts `homeAllowed`). */
const BOARD_SRC = join(import.meta.dirname, "../../../../skills/board/src");
process.env.PYTHONPATH = BOARD_SRC;

/** fence.ts `LEDGER_ENV`, by its value: the name the board skill reads. */
const LEDGER_ENV = "CORRECTIONS_LEDGER";

const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-named-ledger-")));
after(() => rmSync(home, { recursive: true, force: true }));
for (const name of ["AGENT_CHAT_SHARED_DIR", "AGENT_CHAT_DATA_DIR", "PRIME_AGENT_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR", "PI_HOST_THREAD", LEDGER_ENV]) delete process.env[name];

/** The prompt job's two ledgers (board step p538): the ledger of 12-02 13:04:32Z, before c281, and a byte copy of the live one on 12-03. */
const LEDGERS = "/home/sieun/work/p467-prompt-slop/rows/p538-typed-lists/ledgers";
const ledgerDir = join(home, ".prime", "agent", "browser-chat");
const owners = join(ledgerDir, "corrections.json");
mkdirSync(ledgerDir, { recursive: true });
copyFileSync(join(LEDGERS, "ledger-now"), owners);
const sync = join(home, ".local", "share", "prime-sync", "state", "corrections");
mkdirSync(sync, { recursive: true });
writeFileSync(join(sync, "c281.json"), "{}");
const named = join(home, "work", "run-1", "ledger-before-c281");
mkdirSync(join(home, "work", "run-1"), { recursive: true });
copyFileSync(join(LEDGERS, "ledger-before-c281"), named);
/** A folder whose corrections.json is the named file, to build the block a test agent with that file must get. */
const beforeDir = join(home, "before");
mkdirSync(beforeDir);
copyFileSync(named, join(beforeDir, "corrections.json"));
/** The ref of c281's room and post, which only the owner's ledger holds. */
const OWNER = /crawl gate|c281/;

test("its prompt's corrections block comes from the named ledger in every kind of thread, and without one from the owner's", async () => {
  const agentDir = join(home, "agent");
  cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
  const cwd = join(home, "repo");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  const bundled = join(home, "bundled");
  mkdirSync(bundled, { recursive: true });
  const folder = join(home, "agents", "walk");
  mkdirSync(folder, { recursive: true });
  const refs: AgentRef[] = [
    { agent: "ag_walk", dir: folder, role: "work" },
    { agent: "ag_walk", dir: folder, role: "comm", room: "dm_walk", work: "w1" },
    { agent: "ag_walk", dir: folder, role: "job" },
  ];
  const block = async (agent: AgentRef, conversationId: number, dir = ledgerDir) =>
    (await primePromptParts(conversationPromptInput({ agentDir, bundledSkillsDir: bundled, ledgerDir: dir }, { conversationId: conversationId as never, cwd, agent })))
      .filter(part => part.key.startsWith("corrections")).map(part => part.text).join("\n");
  for (const ref of refs) {
    for (const conversation of ref.role === "job" ? [1, 2] : [1]) {
      const label = `${ref.role} ${conversation}`;
      const own = await block({ ...ref, test: true, corrections: named }, conversation);
      assert.ok(own, label);
      assert.equal(own, await block({ ...ref, test: true }, conversation, beforeDir), `${label}: the block the named file gives`);
      assert.doesNotMatch(own, OWNER, label);
    }
  }
  // The work root's block holds c281 from the owner's ledger, for a test agent with no file too.
  assert.match(await block({ ...refs[0]!, test: true }, 1), /- c281 /);
  // A missing named file gives no block, never the owner's.
  assert.equal(await block({ ...refs[0]!, test: true, corrections: join(home, "work", "gone.json") }, 1), "");
});

test("a real agent's ref with a corrections file, or one that is not an absolute path, reads as no ref", () => {
  const ref = { agent: "ag_walk", dir: join(home, "agents", "walk"), role: "job" };
  assert.deepEqual(parseAgentRef({ ...ref, test: true, corrections: named }), { ...ref, test: true, corrections: named });
  assert.equal(parseAgentRef({ ...ref, corrections: named }), undefined);
  assert.equal(parseAgentRef({ ...ref, test: true, corrections: "work/corrections.json" }), undefined);
  assert.equal(parseAgentRef({ ...ref, test: true, corrections: 3 }), undefined);
});

/** What a fenced shell, and the board skill's corrections() in it, read of the owner's ledger. */
function fencedRead(agent: { agent: string; dir: string; corrections?: string }): string {
  const fence = fenceOf(agent, {}, home, "linux");
  const argv = fenceArgv(fence, "linux");
  const script = [
    `cat ${owners}; echo`, `echo env=$${LEDGER_ENV}`, `ls ${sync} 2>&1 | head -1`,
    `python3 -c 'import board; print(board.corrections()); print(board.corrections("c281"))'`,
  ].join("; ");
  const env = { ...process.env, HOME: home, PYTHONPATH: BOARD_SRC };
  const run = spawnSync(argv[0]!, [...argv.slice(1), "sh", "-c", script], { encoding: "utf8", env });
  return `${run.stdout}\n${run.stderr}`;
}

test("on Linux its shell, its board skill and pi-host's read tool get the named ledger at the owner's path", { skip: process.platform !== "linux" }, async () => {
  const agent = { agent: "ag_ledger-walk", dir: join(home, "agents", "ledger-walk"), corrections: named };
  const seen = fencedRead(agent);
  assert.match(seen, /^ {2}c280 /m, seen);
  // Its own copy sits beside its folder, outside what the fence shows, so the board skill reads it at the owner's path.
  // No variable names it, as none does in a real kernel (kernel-env.ts).
  assert.match(seen, /^env=\n/m, seen);
  assert.match(seen, /No correction c281 in /, seen);
  assert.doesNotMatch(seen, /crawl gate|"c281"|^ {2}c281 /m, seen);
  assert.doesNotMatch(seen, /c281\.json/, "prime-sync's checkout of every correction is hidden");

  const fence = fenceOf(agent, {}, home, "linux");
  const read = await new FencedEnv({ cwd: home }, fence).readTextFile(owners, BACKGROUND_CONTEXT);
  assert.ok(read.ok && read.value === readFileSync(named, "utf8"), "pi-host's read tool gets the named file at the owner's path");

  // A test agent with no file named reads its own copy of the owner's ledger (own-ledger.ts), and prime-sync's checkout stays hidden.
  const before = fencedRead({ agent: "ag_ledger-plain", dir: join(home, "agents", "ledger-plain") });
  assert.match(before, /crawl gate/, before);
  assert.match(before, /^c281 \[active\]/m, before);
  assert.doesNotMatch(before, /c281\.json/, before);
  assert.match(before, /^env=\n/m, before);
});

test("on macOS its fence hides the owner's ledger and names the file for the board skill, and a missing file starts no fence", () => {
  const agent = { agent: "ag_ledger-walk", dir: join(home, "agents", "ledger-walk"), corrections: named };
  const fence = fenceOf(agent, {}, home, "darwin");
  const profile = sandboxProfile(fence);
  // prime-sync's checkout reads as absent with his home (fence.ts `macAllowed`), and the owner's ledger is hidden.
  for (const path of [owners, join(home, ".local", "share", "prime-sync", "state", "c281.json")]) assert.ok(!allows(profile, "file-read-data", path), `${path}: ${profile}`);
  assert.deepEqual(fence.ledger, { file: ownLedgerPath(agent.dir), at: [owners] });
  assert.ok(allows(profile, "file-read-data", fence.ledger!.file), profile);
  assert.ok(!fence.hidden.includes(named));
  const board = spawnSync("python3", ["-c", "import board; print(board.corrections())"], {
    encoding: "utf8", env: { ...process.env, HOME: home, PYTHONPATH: join(import.meta.dirname, "../../../../skills/board/src"), [LEDGER_ENV]: named },
  });
  assert.match(board.stdout, /^ {2}c280 /m, board.stderr);
  assert.doesNotMatch(board.stdout, /^ {2}c281 /m);

  const plain = fenceOf({ agent: "ag_ledger-plain", dir: join(home, "agents", "ledger-plain") }, {}, home, "darwin");
  assert.ok(plain.hidden.includes(owners) && plain.ledger?.file === ownLedgerPath(join(home, "agents", "ledger-plain")));
  const empty = join(home, "work", "run-1", "empty.json");
  writeFileSync(empty, "{}");
  const cases: [string, RegExp][] = [[join(home, "work", "gone.json"), /cannot be read as JSON/], [empty, /is no ledger/], [join(beforeDir, "corrections.json"), /is not under ~\/work or ~\/scratch/]];
  for (const [file, why] of cases) assert.throws(() => fenceOf({ ...agent, corrections: file }, {}, home, "linux"), why);
});
