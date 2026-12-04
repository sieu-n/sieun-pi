/**
 * A comm root reads its repo's AGENTS.md without the parts that bind only a thread that changes files (`COMM_REPO_CUTS`): auto-sns-agent's
 * "After code changes" steps and the Convex AI block (d10, 12-04), and sieun-pi's build, commit, release and install parts (d10, 12-05). A warm context that still shows a part keeps it until it moves, a work
 * root and a Prime chat keep the whole file, and the real auto-sns-agent file still holds both anchors with their ends.
 */
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { AUTO_SNS_AGENT_CUTS, commRepoRules, conversationPromptInput, primePromptParts, SIEUN_PI_CUTS } from "../../src/durable/prime-prompt.ts";
import { COMM_BRIEF } from "../../src/durable/room-post.ts";

/** The box's auto-sns-agent AGENTS.md, read from the home before this file points HOME at a temp folder. */
const REAL_FILE = join(homedir(), "Documents/Github/auto-sns-agent/AGENTS.md");
/** sieun-pi's own AGENTS.md, in this checkout. */
const SIEUN_PI_FILE = join(import.meta.dirname, "../../../../AGENTS.md");
const dir = mkdtempSync(join(tmpdir(), "pi-host-comm-repo-rules-"));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);

const REPO = [
  "# Repo",
  "",
  "## Rules",
  "",
  "Commit with commit.mjs.",
  "",
  "## After code changes",
  "",
  "- Check the files you touched with `uv run ruff check <file>`.",
  "",
  "### Checks",
  "",
  "- Run one app's type check as `pnpm -C apps/<app> check`.",
  "",
  "## Map",
  "",
  "| App | Port |",
  "",
  "<!-- convex-ai-start -->",
  "",
  "When working on Convex code, read `convex/_generated/ai/guidelines.md` first.",
  "",
  "<!-- convex-ai-end -->",
  "",
].join("\n");
const LEAN = ["# Repo", "", "## Rules", "", "Commit with commit.mjs.", "", "## Map", "", "| App | Port |", ""].join("\n");

test("both parts go, with the blank line before each, and the next heading stays", () => {
  assert.equal(commRepoRules(REPO), LEAN);
  assert.equal(commRepoRules(`${REPO}\n## Pointers\n`), `${LEAN}\n## Pointers\n`);
});

test("a warm context keeps each part its Project Context still shows, and a file without a part or its end stays whole", () => {
  assert.equal(commRepoRules(REPO, `## /repo/AGENTS.md\n\n${REPO}`), REPO);
  const convexOnly = commRepoRules(REPO, "x\n<!-- convex-ai-start -->\n");
  assert.match(convexOnly, /convex-ai-start/);
  assert.doesNotMatch(convexOnly, /After code changes/);
  assert.equal(commRepoRules("# Repo\n\nRun npm test.\n"), "# Repo\n\nRun npm test.\n");
  const open = "# Repo\n\n<!-- convex-ai-start -->\n\nConvex rules.\n";
  assert.equal(commRepoRules(open), open);
  const last = "# Repo\n\n## After code changes\n\n- Run the tests.\n";
  assert.equal(commRepoRules(last), last, "a last section has no next heading to end it");
});

test("the real auto-sns-agent AGENTS.md still holds both parts with their ends", { skip: !existsSync(REAL_FILE) }, () => {
  const real = readFileSync(REAL_FILE, "utf8");
  for (const { from, to } of AUTO_SNS_AGENT_CUTS) {
    const start = real.indexOf(from);
    assert.ok(start >= 0, `auto-sns-agent AGENTS.md no longer holds ${JSON.stringify(from)}`);
    assert.ok(real.indexOf(to, start + from.length) >= 0, `auto-sns-agent AGENTS.md no longer holds ${JSON.stringify(to)} after ${JSON.stringify(from)}`);
  }
  const lean = commRepoRules(real);
  assert.doesNotMatch(lean, /uv run ruff|pnpm convex:dev|convex\/_generated\/ai\/guidelines\.md/);
  assert.match(lean, /\n## Map\n[\s\S]*\n## Pointers\n/);
});

test("sieun-pi's AGENTS.md still holds its three parts, and a comm root keeps only the rules a thread that changes no file can break", () => {
  const real = readFileSync(SIEUN_PI_FILE, "utf8");
  for (const { from, to } of SIEUN_PI_CUTS) {
    const start = real.indexOf(from);
    assert.ok(start >= 0, `sieun-pi AGENTS.md no longer holds ${JSON.stringify(from)}`);
    assert.ok(real.indexOf(to, start + from.length) >= 0, `sieun-pi AGENTS.md no longer holds ${JSON.stringify(to)} after ${JSON.stringify(from)}`);
  }
  const lean = commRepoRules(real);
  assert.doesNotMatch(lean, /npm run check|pi-pool\/install\.py|release-apps-chat|install-pi-host-box|commit-tree|core\.hooksPath|third-party skill/);
  assert.match(lean, /^# sieun-pi\n\nThis repository owns[^\n]*\n\nEvery box runs `components\/prime-sync`/);
  assert.match(lean, /\n\nNever kill the Prime Agent supervisor[\s\S]*\n\nNever attach a debugger[\s\S]*\n\nEvery limit in sieun-pi and pi-pool is a soft cap[^\n]*\n$/);
});

/** A copy of the fixture agent dir and a repo cwd whose AGENTS.md has both parts. */
function fixture(name: string) {
  const root = join(dir, name);
  const agentDir = join(root, "agent");
  cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
  const cwd = join(root, "repo");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "AGENTS.md"), REPO);
  const bundled = join(root, "bundled");
  mkdirSync(bundled);
  const folder = join(root, "agents", "vent");
  mkdirSync(folder, { recursive: true });
  return { agentDir, cwd, bundled, ledgerDir: join(agentDir, "browser-chat"), folder };
}

test("a comm root's Project Context goes without both parts, a warm one that shows them keeps them, and a work root and a chat keep them", async () => {
  const f = fixture("roots");
  const options = { agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir };
  const at = { conversationId: ROOT_CONVERSATION_ID, cwd: f.cwd };
  const contextOf = async (input: Parameters<typeof primePromptParts>[0]) =>
    (await primePromptParts({ ...input, ownLast: false })).find(part => part.key === "context")?.text ?? "";

  const comm = conversationPromptInput(options, { ...at, agent: { agent: "ag_vent", dir: f.folder, role: "comm", room: "dm_vent", work: "w-1" } });
  assert.equal(comm.brief, COMM_BRIEF);
  const cold = await contextOf(comm);
  assert.ok(cold.includes(`## ${join(f.cwd, "AGENTS.md")}\n\n${LEAN}`), cold);

  const work = await contextOf(conversationPromptInput(options, { ...at, agent: { agent: "ag_vent", dir: f.folder, role: "work" } }));
  assert.ok(work.includes(REPO), "a work root keeps the whole file");
  const chat = await contextOf({ ...options, cwd: f.cwd, depth: 0 });
  assert.ok(chat.includes(REPO), "a Prime chat keeps the whole file");

  // A comm root that began before the cut shows both parts and keeps them, so its cache holds; the request that moves it takes them out.
  const shown = { preamble: "Working directory", context: work };
  const warm = conversationPromptInput(options, { ...at, agent: { agent: "ag_vent", dir: f.folder, role: "comm", room: "dm_vent", work: "w-1" }, shown });
  assert.equal(warm.shownContext, work);
  assert.ok((await contextOf(warm)).includes(REPO));
  const moved = conversationPromptInput(options, { ...at, agent: { agent: "ag_vent", dir: f.folder, role: "comm", room: "dm_vent", work: "w-1" }, shown, moves: true });
  assert.equal(moved.shownContext, undefined);
  assert.ok((await contextOf(moved)).includes(LEAN));
});
