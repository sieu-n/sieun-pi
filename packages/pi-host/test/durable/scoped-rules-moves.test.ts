/**
 * Which calls bring a path-scoped rule file to an agent whose `agent.ref` says `rulesAt: "touch"` (`scoped-rules.ts` touchedPaths), and
 * that the first-write trigger of every other agent (`writtenPaths`) stays as it was (board step p559, 12-03).
 *
 * Until 12-03 the touch trigger read a command's relative paths against the folder the command started in. Two api-portal jobs read files
 * with `cd apps/api-portal && sed -n ... src/lib/usage-ledger.ts` for 19 s and 97 s and got no rule file, until a call named a path from the
 * repo root (threads 64beae16 and 871524ce, job conversations 22 and 21). The cells below are theirs, word for word.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ToolHookCall } from "@earendil-works/pi-durable";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-scoped-moves-")));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
after(() => rmSync(dir, { recursive: true, force: true }));

const { hostRules, touchedPaths, writtenPaths } = await import("../../src/durable/scoped-rules.ts");

const repo = join(dir, "auto-sns-agent");
const portal = join(repo, "apps/api-portal");
const FILES = ["src/lib/usage-ledger.ts", "src/lib/usage/PortalUsage.svelte", "src/lib/usage/portal-usage.ts", "src/lib/portal-redesign.ts", "src/lib/server/usage-log.ts", "tests/unit/portal-usage.test.ts", "package.json"];
for (const file of FILES) {
  mkdirSync(join(portal, file, ".."), { recursive: true });
  writeFileSync(join(portal, file), "x\n");
}
mkdirSync(join(repo, "docs"), { recursive: true });
writeFileSync(join(repo, "docs/readme.md"), "# docs\n");
mkdirSync(join(repo, ".claude/rules"), { recursive: true });
writeFileSync(join(repo, ".claude/rules/always.md"), "Always name the file you changed.\n");
writeFileSync(join(repo, ".claude/rules/app-api-portal.md"), "---\npaths:\n  - 'apps/api-portal/**'\n---\n\nPortal rule.\n");
writeFileSync(join(repo, ".claude/rules/svelte.md"), "---\npaths:\n  - '**/*.svelte'\n---\n\nSvelte rule.\n");
writeFileSync(join(repo, ".claude/rules/testing-rules.md"), "---\npaths:\n  - '**/tests/**'\n  - '**/*.test.*'\n---\n\nTesting rule.\n");

type Call = { name: string; arguments: Record<string, unknown> };
const bash = (command: string): Call => ({ name: "bash", arguments: { command } });
const cell = (code: string): Call => ({ name: "ipython", arguments: { code } });
const RUN = { since: 0, session: "no-session" };

/** A kernel folder whose kernel-cwd.json says the live kernel (this process) sits in `cwd`, as kernel-cwd.py writes it. */
function kernelAt(cwd: string): string {
  const folder = mkdtempSync(join(dir, "kernel-"));
  writeFileSync(join(folder, "kernel-cwd.json"), JSON.stringify({ pid: process.pid, host: hostname(), cwd }));
  return folder;
}

/** The scoped rule files, by name, the call brings to a context that holds none yet, at the first touch. */
function shown(call: Call, ctx: Record<string, unknown> = { cwd: repo }): string[] {
  const found = touchedPaths({ id: "c1", ...call } as ToolHookCall, ctx, RUN);
  return hostRules().rulesFor(found, ctx, new Set()).filter(rule => rule.paths).map(rule => rule.file.split("/").at(-1)!).sort();
}

const PORTAL = ["app-api-portal.md"];

test("the first measured run's cells, which cd into apps/api-portal and name files from there, bring its rule file", () => {
  // Thread 64beae16, job conversation 22, entries 48 and 69 (12-03 12:30:31Z and 12:30:46Z).
  assert.deepEqual(shown(cell(`r = await bash('cd apps/api-portal && ls src/lib/usage; grep -n "endpointList\\\\|endpoint" src/lib/usage/PortalUsage.svelte | head -60; grep -rn "PortalUsage" src --include=*.svelte --include=*.ts | head; ls src/lib/legacy src/routes/legacy | head -50')\nprint(r.output)`)), ["app-api-portal.md", "svelte.md"]);
  assert.deepEqual(shown(cell(`r = await bash('cd apps/api-portal && sed -n 1,150p tests/unit/portal-usage.test.ts')\nprint(r.output)`)), ["app-api-portal.md", "testing-rules.md"]);
});

test("the second measured run's cells, which cd into apps/api-portal and read src/lib/usage-ledger.ts, bring its rule file", () => {
  // Thread 871524ce, job conversation 21, entries 56 and 72 (12-03 11:20:44Z and 11:20:56Z).
  assert.deepEqual(shown(cell(`r = await bash('cd apps/api-portal && rg -n "errorCode|httpStatus|platform|network|groupV2Calls|interface UsageLogRow|V2CallEntry" src/lib/usage-ledger.ts | head -80')\nprint(r.output)`)), PORTAL);
  assert.deepEqual(shown(cell(`r = await bash('cd apps/api-portal && sed -n 200,258p src/lib/usage-ledger.ts; cat src/lib/server/usage-log.ts | head -60')\nprint(r.output)`)), PORTAL);
});

test("each shell shape that moves into a rule's folder brings the rule, with or without a file named from there", () => {
  for (const command of [
    "cd apps/api-portal && sed -n 1,80p src/lib/usage-ledger.ts",
    "cd apps/api-portal; cat src/lib/usage-ledger.ts",
    "(cd apps/api-portal && cat src/lib/usage-ledger.ts)",
    "pushd apps/api-portal && cat src/lib/usage-ledger.ts",
    "git -C apps/api-portal log -1 -- src/lib/usage-ledger.ts",
    "cd apps && cd api-portal && cat package.json",
    `cd "${portal}" && wc -l package.json`,
    "cd apps/api-portal && npm test",
    "pnpm -C apps/api-portal check",
    "npm --prefix apps/api-portal run build",
  ]) assert.deepEqual(shown(bash(command)), PORTAL, command);
});

test("each cell shape that moves into a rule's folder brings the rule", () => {
  for (const code of [
    `r = await bash("cd apps/api-portal && cat src/lib/usage-ledger.ts")`,
    `R = '${portal}'\nr = await bash(f'cd {R} && cat src/lib/usage-ledger.ts')`,
    `import os\nos.chdir('apps/api-portal')\nprint(os.listdir('.'))`,
    `import subprocess\nsubprocess.run(['sed', '-n', '1,5p', 'src/lib/usage-ledger.ts'], cwd='apps/api-portal')`,
    `import subprocess\nsubprocess.run('cat package.json', shell=True, cwd="${portal}")`,
  ]) assert.deepEqual(shown(cell(code)), PORTAL, code);
});

test("a cell's relative path after an earlier cell's os.chdir reads against the kernel's reported cwd", () => {
  assert.deepEqual(shown(cell("print(open('src/lib/usage-ledger.ts').read())"), { cwd: repo, rlmSessionDir: kernelAt(portal) }), PORTAL);
});

test("a move into a folder no glob covers whole, or a word that is no folder, brings nothing", () => {
  for (const command of ["cd docs && cat readme.md", "cd apps && ls", "rg -C 3 usage src", "cd - && ls", "cd $R/apps/api-portal && ls"]) assert.deepEqual(shown(bash(command)), [], command);
  assert.deepEqual(shown(bash("cd apps/api-portal/src/lib/usage && ls")), PORTAL, "a folder under the rule's folder is under its glob too");
});

test("the first-write trigger shows the same rule files for a fixed list of calls as it did before the touch trigger read moves", () => {
  // Each step runs its write, then asks writtenPaths with the clock from before it, as pi-host's afterTool does (`CallRun.since`).
  const steps: { call: Call; write?: string }[] = [
    { call: bash("cd apps/api-portal && sed -n 1,80p src/lib/usage-ledger.ts") },
    { call: bash("cd apps/api-portal && sed -i s/x/y/ src/lib/usage-ledger.ts"), write: "src/lib/usage-ledger.ts" },
    { call: bash("pnpm -C apps/api-portal check") },
    { call: cell("import os\nos.chdir('apps/api-portal')\nprint(open('tests/unit/portal-usage.test.ts').read())") },
    { call: bash("cat docs/readme.md > apps/api-portal/src/lib/usage/PortalUsage.svelte"), write: "src/lib/usage/PortalUsage.svelte" },
    { call: { name: "write", arguments: { path: "apps/api-portal/src/lib/portal-redesign.ts", content: "y\n" } }, write: "src/lib/portal-redesign.ts" },
    { call: cell("open('apps/api-portal/tests/unit/portal-usage.test.ts', 'w').write('y')"), write: "tests/unit/portal-usage.test.ts" },
  ];
  const held = new Set<string>();
  const out: string[][] = [];
  for (const [at, step] of steps.entries()) {
    const since = Date.now();
    // A file's change time comes from the kernel's coarse clock, a few ms behind Date.now(), and a call runs longer than that before it writes.
    while (Date.now() < since + 10);
    if (step.write) writeFileSync(join(portal, step.write), `y${at}\n`);
    const found = writtenPaths({ id: `w${at}`, ...step.call } as ToolHookCall, { cwd: repo }, { since, session: "no-session" });
    out.push(hostRules().rulesFor(found, { cwd: repo }, held).map(rule => rule.file.split("/").at(-1)!).sort());
  }
  // The list origin/main c0e0ae108 gives: a `cd` and a relative `sed -i` write show nothing, a write that names its path from the root does.
  assert.deepEqual(out, [[], [], [], [], ["app-api-portal.md", "svelte.md"], [], ["testing-rules.md"]]);
});
