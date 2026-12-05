import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The Mac heavy check note (packages/sieun-rules/src/heavy-check.ts), global rule 6. On 11-04 at 16:20:55 KST the job 'onboarding paywall
// back' ran `pnpm check` in auto-sns-agent apps/search through its kernel's bash() on the owner's Mac, and its tsgo tree grew from 0.1 to
// 7.52 GB in a minute while swap went from 11.5 to 13.3 GB. These commands are only fed to the handlers; nothing here runs them.
const root = realpathSync(mkdtempSync(join(tmpdir(), "global-rules-heavy-")));
const saved = { log: process.env.GLOBAL_RULES_LOG, platform: process.env.GLOBAL_RULES_PLATFORM };
process.env.GLOBAL_RULES_LOG = join(root, "global-rules.log");
const guard = await import("../packages/sieun-rules/src/guard.ts");
const sendCheck = await import("../packages/sieun-rules/src/send-check.ts");
test.after(() => {
  for (const [key, name] of [["log", "GLOBAL_RULES_LOG"], ["platform", "GLOBAL_RULES_PLATFORM"]]) {
    if (saved[key] === undefined) delete process.env[name];
    else process.env[name] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

// A checkout shaped like auto-sns-agent: its commit.mjs, the kit-check.mjs every app's check runs, and apps/search's check and test scripts.
const asa = join(root, "auto-sns-agent");
const search = join(asa, "apps", "search");
for (const dir of [join(asa, ".git"), join(asa, "scripts/repo/agent"), join(asa, "packages/config"), search]) mkdirSync(dir, { recursive: true });
writeFileSync(join(asa, "scripts/repo/agent/commit.mjs"), "");
writeFileSync(join(asa, "packages/config/kit-check.mjs"), "import { spawnSync } from 'node:child_process';\nspawnSync('svelte-check', process.argv.slice(2));\n");
writeFileSync(join(search, "package.json"), JSON.stringify({ scripts: {
  check: "pnpm i18n:compile && NODE_OPTIONS=--max-old-space-size=8192 node ../../packages/config/kit-check.mjs --tsconfig ./tsconfig.json --tsgo --incremental",
  "i18n:compile": "paraglide-js compile",
  test: "pnpm i18n:compile && vitest run",
} }));
// A checkout shaped like sieun-pi.
const pi = join(root, "sieun-pi");
for (const dir of [join(pi, ".git"), join(pi, "packages/sieun-rules"), join(pi, "apps/chat")]) mkdirSync(dir, { recursive: true });

const event = (toolName, text, id = "t") => ({ type: "tool_call", toolCallId: id, toolName, input: toolName === "bash" ? { command: text } : { code: text } });
const kernel = (text, cwd) => sendCheck.judgeKernelCheck({ kind: "shell", text, cwd });

test("on the Mac, the 11-04 `pnpm check` in apps/search runs from the kernel with a note that names its cost and the CI path", async () => {
  process.env.GLOBAL_RULES_PLATFORM = "darwin";
  const result = await kernel("pnpm check", search);
  assert.equal(result.block, false);
  assert.match(result.warning, /Mac heavy check: `pnpm check` runs here on the owner's Mac/);
  assert.match(result.warning, /kit-check\.mjs runs a whole-app type check/);
  assert.match(result.warning, /7\.52 GB/);
  assert.match(result.warning, /commit\.mjs --probe <files>/);
  // Prime's bash() wraps the command in its status script (rlm/bash.py _status_script), and the redirect reader joins the lines after `2>&1`.
  const wrapped = await kernel("exec 9>&0 8>&1 0</dev/null\nread -r _prime_agent_gate <&9 || exit 127\n{\npnpm test 2>&1\n} 8>&- 9>&-\n__prime_status=$?\n", search);
  assert.match(wrapped.warning, /Mac heavy check: `pnpm test` runs here/);
  for (const [text, cwd] of [
    [`cd ${search} && pnpm check`, root],
    ["pnpm -C apps/search check", asa],
    ["pnpm --filter search check", asa],
    ["pnpm test", search],
    ["npx vitest run", search],
    ["npx svelte-check --tsconfig ./tsconfig.json", search],
    ["npx tsc --noEmit -p convex/tsconfig.tests.json", asa],
    ["pnpm exec tsgo --noEmit", search],
    ["npx turbo run check --filter=search", asa],
    ["bash -lc 'cd apps/search && pnpm check'", asa],
  ]) {
    const r = await kernel(text, cwd);
    assert.equal(r.block, false, text);
    assert.match(r.warning ?? "", /Mac heavy check/, text);
  }
});

test("on the Mac, checks of named files and version reads run with no note", async () => {
  process.env.GLOBAL_RULES_PLATFORM = "darwin";
  for (const [text, cwd] of [
    ["node_modules/.bin/vitest run tests/unit/a.test.ts", search],
    ["npx tsc --noEmit src/a.ts", asa],
    ["npx tsc --version", asa],
    ["pnpm i18n:compile", search],
    ["git status", asa],
  ]) assert.deepEqual(await kernel(text, cwd), { block: false }, text);
});

test("a bash tool call runs and its result carries the note; an ipython cell is left to the kernel half", async () => {
  process.env.GLOBAL_RULES_PLATFORM = "darwin";
  assert.equal(await guard.onToolCall(event("bash", `cd ${search} && pnpm check`, "c1"), { cwd: root }), undefined);
  const out = guard.onToolResult({ toolCallId: "c1", content: [{ type: "text", text: "svelte-check found 0 errors" }] });
  assert.equal(out.content[0].text, "svelte-check found 0 errors");
  assert.match(out.content[1].text, /Mac heavy check/);
  assert.equal(guard.onToolResult({ toolCallId: "c1", content: [] }), undefined);
  assert.equal(await guard.onToolCall(event("ipython", `r = await bash("cd ${search} && pnpm check")`, "c2"), { cwd: root }), undefined);
  assert.equal(guard.onToolResult({ toolCallId: "c2", content: [] }), undefined);
});

test("in sieun-pi the note names the box command in us-metal02's checkout", async () => {
  process.env.GLOBAL_RULES_PLATFORM = "darwin";
  const r = await kernel("npx svelte-check", join(pi, "apps/chat"));
  assert.match(r.warning, /ssh us-metal02 'cd ~\/src\/sieun-pi\/apps\/chat && git log -1 --format=%h && heavy 8G -- npx svelte-check'/);
});

test("on the Mac, the 11-06 `vercel inspect` runs with a note that names the curl reader, and other vercel commands get none", async () => {
  process.env.GLOBAL_RULES_PLATFORM = "darwin";
  const r = await kernel("vercel inspect dpl_FYSwcBikmzEojUTfEQgRWuQfctv1 --scope sieuns-projects", search);
  assert.equal(r.block, false);
  assert.match(r.warning, /Mac heavy check: `vercel inspect dpl_FYSwcBikmzEojUTfEQgRWuQfctv1 --scope sieuns-projects` runs here/);
  assert.match(r.warning, /4\.41 GB/);
  const reader = r.warning.match(/`sh '([^']+vercel-deployment\.sh)'/)?.[1];
  assert.ok(reader && existsSync(reader), r.warning);
  assert.match((await kernel("npx vercel --scope sieuns-projects inspect staging.virev.ai", asa)).warning ?? "", /vercel-deployment\.sh/);
  for (const text of ["vercel ls --scope sieuns-projects", "vercel logs --project auto-sns-search --json", "vercel --version"]) {
    assert.deepEqual(await kernel(text, search), { block: false }, text);
  }
  process.env.GLOBAL_RULES_PLATFORM = "linux";
  assert.deepEqual(await kernel("vercel inspect dpl_FYSwcBikmzEojUTfEQgRWuQfctv1", search), { block: false });
});

test("on us-metal02 and in CI the same commands run with no note", async () => {
  process.env.GLOBAL_RULES_PLATFORM = "linux";
  assert.deepEqual(await kernel("pnpm check", search), { block: false });
  assert.equal(await guard.onToolCall(event("bash", `cd ${search} && pnpm check`, "c3"), { cwd: root }), undefined);
  assert.equal(guard.onToolResult({ toolCallId: "c3", content: [] }), undefined);
});

// auto-sns-agent 380be3218: on the Mac kit-check.mjs runs apps/search's check as the scoped save check (1.19 GB and 7 s there on 11-08),
// so that run gets no note, while KIT_CHECK_WHOLE=1 and the other apps, which still run the whole check, keep it.
test("on the Mac, a kit-check.mjs with scopedOnMac runs apps/search's check with no note unless KIT_CHECK_WHOLE asks for the whole app", async () => {
  process.env.GLOBAL_RULES_PLATFORM = "darwin";
  const scoped = join(root, "auto-sns-agent-scoped");
  for (const dir of [join(scoped, ".git"), join(scoped, "scripts/repo/agent"), join(scoped, "packages/config"), join(scoped, "apps/search"), join(scoped, "apps/admin")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(scoped, "scripts/repo/agent/commit.mjs"), "");
  writeFileSync(join(scoped, "packages/config/kit-check.mjs"), "export const SCOPED_APP = 'apps/search';\nexport const scopedOnMac = () => true;\nspawnSync('svelte-check', process.argv.slice(2));\n");
  const check = "pnpm i18n:compile && node ../../packages/config/kit-check.mjs --tsconfig ./tsconfig.json --tsgo --incremental";
  for (const app of ["search", "admin"]) writeFileSync(join(scoped, "apps", app, "package.json"), JSON.stringify({ scripts: { check, "i18n:compile": "paraglide-js compile" } }));
  for (const [text, cwd] of [["pnpm -C apps/search check", scoped], ["pnpm check", join(scoped, "apps/search")]]) {
    assert.deepEqual(await kernel(text, cwd), { block: false }, text);
  }
  for (const [text, cwd] of [
    ["KIT_CHECK_WHOLE=1 pnpm -C apps/search check", scoped],
    ["export KIT_CHECK_WHOLE=1; pnpm check", join(scoped, "apps/search")],
    ["pnpm -C apps/admin check", scoped],
  ]) assert.match((await kernel(text, cwd)).warning ?? "", /Mac heavy check/, text);
});

// 11-08 at 11:11Z the job 'staging design fix 11-08' ran virev-demo's whole check on the Mac from its us-metal02 kernel over ssh, and at
// 11:12:30Z the Mac read unusable with that tree at 5.17 GB and 10,686 swap-outs a second. These are its two commands as its kernel ran them.
test("on us-metal02, a check a box kernel sends to the Mac over ssh runs with a note that names ssh and the off-Mac path", async () => {
  process.env.GLOBAL_RULES_PLATFORM = "linux";
  const savedHome = process.env.HOME;
  process.env.HOME = root;
  try {
    const demo = join(asa, "apps", "virev-demo");
    mkdirSync(demo, { recursive: true });
    const check = "node scripts/materialize.mjs && NODE_OPTIONS=--max-old-space-size=8192 node ../../packages/config/kit-check.mjs --tsconfig ./tsconfig.json --tsgo --incremental --threshold error";
    writeFileSync(join(demo, "package.json"), JSON.stringify({ scripts: { check } }));
    const mac = (cmd) => `ssh mac 'export PATH=/Users/sieunpark/.hermes/node/bin:$PATH; cd ~/auto-sns-agent && ${cmd.replaceAll("'", "'\\''")}'`;
    const first = await kernel(mac("cd apps/virev-demo && pnpm check 2>&1 | tail -25"), root);
    assert.equal(first.block, false);
    assert.match(first.warning ?? "", /Mac heavy check: `pnpm check` runs on the owner's Mac over `ssh mac`, because its `check` script runs/);
    assert.match(first.warning, /commit\.mjs --probe <files>/);
    const second = await kernel(mac(`mkdir -p ~/scratch/01a1bad2 && cd apps/virev-demo && (nohup sh -c '${check}; echo EXIT=$?' > ~/scratch/01a1bad2/check.log 2>&1 &) ; echo started`), root);
    assert.match(second.warning ?? "", /over `ssh mac`, because kit-check\.mjs runs a whole-app type check/);
    for (const text of [`ssh -o BatchMode=yes sieunpark@100.66.173.18 'cd ${demo} && npx vitest run'`, `ssh -tt main-dev-sieuns-macbook-pro-m2max.tail0c093d.ts.net "bash -lc 'cd ${demo} && pnpm check'"`]) {
      assert.match((await kernel(text, root)).warning ?? "", /Mac heavy check: .* over `ssh /, text);
    }
    assert.equal(await guard.onToolCall(event("bash", mac("cd apps/virev-demo && pnpm check"), "c4"), { cwd: root }), undefined);
    assert.match(guard.onToolResult({ toolCallId: "c4", content: [] }).content[0].text, /over `ssh mac`/);
    for (const text of [`ssh us-metal01 'cd ${demo} && pnpm check'`, mac("cd apps/virev-demo && node_modules/.bin/vitest run tests/unit/a.test.ts"), mac("git status"), "ssh mac"]) {
      assert.deepEqual(await kernel(text, root), { block: false }, text);
    }
    process.env.GLOBAL_RULES_PLATFORM = "darwin";
    assert.deepEqual(await kernel(`ssh us-metal02 'cd ${demo} && pnpm check'`, root), { block: false });
  } finally {
    process.env.HOME = savedHome;
  }
});

// The SCOPED table that names apps/virev-demo beside apps/search: its scoped check peaked at 1.0 to 1.7 GB on us-metal02, against 4.0 GB whole.
test("on the Mac, every app a kit-check.mjs SCOPED table names runs its check with no note, and an app it does not name keeps it", async () => {
  process.env.GLOBAL_RULES_PLATFORM = "darwin";
  const table = join(root, "auto-sns-agent-table");
  for (const dir of [join(table, ".git"), join(table, "scripts/repo/agent"), join(table, "packages/config"), ...["search", "virev-demo", "admin"].map((a) => join(table, "apps", a))]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(table, "scripts/repo/agent/commit.mjs"), "");
  writeFileSync(join(table, "packages/config/kit-check.mjs"), "export const SCOPED = {\n\t'apps/search': ['a.mjs', 'SEARCH'],\n\t'apps/virev-demo': ['b.mjs', 'VIREV_DEMO'],\n};\nexport const scopedOnMac = () => true;\nspawnSync('svelte-check', []);\n");
  for (const app of ["search", "virev-demo", "admin"]) writeFileSync(join(table, "apps", app, "package.json"), JSON.stringify({ scripts: { check: "node ../../packages/config/kit-check.mjs --tsconfig ./tsconfig.json --tsgo" } }));
  assert.deepEqual(await kernel("pnpm check", join(table, "apps/virev-demo")), { block: false });
  assert.deepEqual(await kernel("pnpm -C apps/search check", table), { block: false });
  assert.match((await kernel("pnpm -C apps/admin check", table)).warning ?? "", /Mac heavy check/);
  assert.match((await kernel("KIT_CHECK_WHOLE=1 pnpm check", join(table, "apps/virev-demo"))).warning ?? "", /Mac heavy check/);
  writeFileSync(join(table, "packages/config/kit-check.test.mjs"), "import { scopedOnMac } from './kit-check.mjs';\n// svelte-check\n");
  assert.deepEqual(await kernel("node --test --test-isolation=none packages/config/kit-check.test.mjs", table), { block: false });
});

// 12-02 at 09:51 KST a job's `heap` over ssh froze the owner's sw factory window for 3.8 s while he used it (global rule 6).
test("on us-metal02, heap, sample, leaks, spindump and vmmap sent to the Mac over ssh run with a note that names ps, footprint and top", async () => {
  process.env.GLOBAL_RULES_PLATFORM = "linux";
  for (const text of [
    "ssh mac 'heap 4821'",
    "ssh mac 'pgrep -n sw-factory | xargs echo; sample 4821 3 -file /tmp/s.txt'",
    "ssh mac 'cd /tmp && leaks 4821 | head -40'",
    "ssh mac 'sudo spindump 4821 2 -o /tmp/spin.txt'",
    "ssh sieunpark@100.66.173.18 vmmap --summary 4821",
  ]) {
    const r = await kernel(text, root);
    assert.equal(r.block, false, text);
    assert.match(r.warning ?? "", /Mac heavy check: `(?:heap|sample|leaks|spindump|vmmap)[^`]*` runs on the owner's Mac over `ssh /, text);
    assert.match(r.warning, /pauses or samples a live process/, text);
    assert.match(r.warning, /3\.8 s/, text);
    assert.match(r.warning, /`ps`, `footprint` and `top`/, text);
  }
  assert.equal(await guard.onToolCall(event("bash", "ssh mac 'heap 4821'", "c5"), { cwd: root }), undefined);
  assert.match(guard.onToolResult({ toolCallId: "c5", content: [] }).content[0].text, /`heap` runs on the owner's Mac over `ssh mac`/);
  process.env.GLOBAL_RULES_PLATFORM = "darwin";
  assert.match((await kernel("heap 4821", root)).warning ?? "", /`heap` runs here on the owner's Mac/);
});

test("ps, footprint and top over the same ssh, heap on us-metal02 and a path or printed word that only holds a probe's name get no note", async () => {
  process.env.GLOBAL_RULES_PLATFORM = "linux";
  for (const text of [
    "ssh mac 'ps -o rss= -p 4821'",
    "ssh mac 'footprint --sample 1 4821'",
    "ssh mac 'top -l 1 -o mem -n 10'",
    "heap 4821",
    "sample 4821 3",
    "ssh us-metal01 'heap 4821'",
    "ssh mac 'cat ~/heap/notes.txt && ls /tmp/heapdump.json'",
    "ssh mac 'echo \"run heap and vmmap later\"'",
    "ssh mac 'python3 ~/scratch/sample.py'",
  ]) assert.deepEqual(await kernel(text, root), { block: false }, text);
});
