/**
 * The `skills` section lists what the thread's kind lists (`skill-lists.ts`): a comm root its eight, and a work root, a job and a duty job
 * every loaded skill but the seven cut ones, byte for byte the same at one home. A skill from Prime's install folder is listed by a path
 * that a Prime release does not change, and the base prompt still names every Python import, since the kernel imports them whatever the
 * list says.
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ROOT_CONVERSATION_ID, type ConversationId } from "@earendil-works/pi-durable";
import { conversationPromptInput, primeModules, primePromptParts, primeResources } from "../../src/durable/prime-prompt.ts";
import { skillsUpdate } from "../../src/durable/section-updates.ts";
import { atStablePaths, COMM_LISTED, listedSkills, PRIME_SKILLS_LINK, primeSkillsLink, WORK_UNLISTED } from "../../src/durable/skill-lists.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-skill-lists-"));
after(() => rmSync(dir, { recursive: true, force: true }));
// Prime's loader also reads ~/.agents/skills; an empty home keeps this box's own skills out of the fixture's prompt.
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);

/** The 26 skills every thread listed on 11-30: those of the agent dir, then those of Prime's install folder. */
const AGENT_DIR_SKILLS = ["virev-design", "frontend-implementation", "aside-browser", "setup-pstack", "websearch", "unslop", "board", "mac-screen", "modern-web-guidance",
  "frontend-design", "wiki", "why", "typescript-best-practices", "sw-factory", "resume-paused-sessions", "refine-harness"];
const INSTALL_SKILLS = ["edit", "goal", "mcp", "skill-creator", "refine", "attach-image", "agent-observe", "compact", "agent-message", "rlm-heartbeat"];
const PYTHON = new Set(["aside-browser", "websearch", "board", "wiki", "edit", "goal", "refine", "attach-image", "agent-observe", "compact", "agent-message", "rlm-heartbeat"]);

function addSkill(root: string, name: string): void {
  const folder = join(root, name);
  mkdirSync(folder, { recursive: true });
  // The fixture agent dir brings its own unslop, whose text the `writing` section reads.
  if (name !== "unslop") writeFileSync(join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Use for ${name} work.\n---\n\n# ${name}\n`);
  if (!PYTHON.has(name)) return;
  const module = name.replaceAll("-", "_");
  mkdirSync(join(folder, "src", module), { recursive: true });
  writeFileSync(join(folder, "pyproject.toml"), `[project]\nname = "${name}"\nversion = "0"\n`);
  writeFileSync(join(folder, "src", module, "__init__.py"), "");
}

/** The fixture agent dir with the 16 agent dir skills, a Prime release folder with the ten install-folder skills, and a repo home. */
function fixture(name: string, release = "0.9.8-test.51-linux-x64-3e5c3415") {
  const root = join(dir, name);
  const agentDir = join(root, "agent");
  cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
  for (const skill of AGENT_DIR_SKILLS) addSkill(join(agentDir, "skills"), skill);
  const bundled = join(root, "releases", release, "skills");
  for (const skill of INSTALL_SKILLS) addSkill(bundled, skill);
  const cwd = join(root, "repo");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeFileSync(join(cwd, "AGENTS.md"), "# Repo rules\n\nRun npm test before a commit.\n");
  return { root, agentDir, bundled, cwd, ledgerDir: join(agentDir, "browser-chat") };
}

const namesOf = (section: string): string[] => [...section.matchAll(/<name>([^<]+)<\/name>/g)].map(match => match[1]!);
const locationsOf = (section: string): string[] => [...section.matchAll(/<location>([^<]+)<\/location>/g)].map(match => match[1]!);

type Fixture = ReturnType<typeof fixture>;
/** The parts of one conversation's first request, built as `primePrompt` builds them. */
async function partsOf(f: Fixture, at: { conversation: number; role?: "work" | "job" | "comm"; file: string }): Promise<Map<string, string>> {
  const agent = at.role === undefined ? undefined
    : at.role === "comm" ? { agent: "keeper", dir: join(f.root, "agents", "keeper"), role: "comm" as const, room: "ch_1", work: "w" }
      : { agent: "keeper", dir: join(f.root, "agents", "keeper"), role: at.role };
  const input = conversationPromptInput({ agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir }, {
    conversationId: at.conversation as ConversationId, cwd: f.cwd, thread: { id: at.file, file: `/threads/${at.file}.sqlite`, name: at.file }, ...(agent ? { agent } : {}),
  });
  return new Map((await primePromptParts({ ...input, skip: new Set([...input.skip ?? [], "harness"] as const) })).map(part => [part.key, part.text]));
}

test("a comm root lists its eight skills, and a work root, a job and a duty job list every loaded skill but the seven cut ones, byte for byte the same", async () => {
  const f = fixture("kinds");
  const work = await partsOf(f, { conversation: ROOT_CONVERSATION_ID, role: "work", file: "work" });
  const job = await partsOf(f, { conversation: 2, role: "work", file: "work" });
  const duty = await partsOf(f, { conversation: ROOT_CONVERSATION_ID, role: "job", file: "duty" });
  const bare = await partsOf(f, { conversation: ROOT_CONVERSATION_ID, file: "solo" });
  const comm = await partsOf(f, { conversation: ROOT_CONVERSATION_ID, role: "comm", file: "comm" });

  // The fixture agent dir adds skills of its own (alpha, pyskill) to the 26, which a work thread lists like any skill nobody cut.
  const loaded = (await primeResources(f.agentDir, f.cwd, f.bundled)).skills.filter(skill => !skill.disableModelInvocation).map(skill => skill.name);
  for (const name of [...AGENT_DIR_SKILLS, ...INSTALL_SKILLS]) assert.ok(loaded.includes(name), `the fixture loads ${name}`);
  assert.deepEqual(namesOf(work.get("skills")!), loaded.filter(name => !WORK_UNLISTED.has(name)), "in the order Prime's loader gave");
  assert.equal(namesOf(work.get("skills")!).length, loaded.length - 7);
  for (const name of WORK_UNLISTED) assert.ok(loaded.includes(name), `${name} is a skill the box loads`);
  assert.equal(job.get("skills"), work.get("skills"), "a job lists what its work thread lists");
  assert.equal(duty.get("skills"), work.get("skills"), "a duty job lists what a work thread at its home lists");
  assert.equal(bare.get("skills"), work.get("skills"), "a thread with no agent lists a work thread's skills");

  assert.deepEqual([...namesOf(comm.get("skills")!)].sort(), [...COMM_LISTED].sort());
  for (const name of COMM_LISTED) assert.ok(loaded.includes(name), `${name} is a skill the box loads`);
  assert.match(comm.get("writing")!, /^# Writing standard\n/, "a comm root reads the unslop text in its writing section, with no list entry");

  // Every kind's base prompt names each Python import the kernel has, listed or not, and says how to read one's API.
  const imports = /Installed Python skill modules \(pre-imported\): ([^\n]+)\./;
  for (const [kind, parts] of [["work", work], ["job", job], ["duty", duty], ["comm", comm]] as const) {
    const line = imports.exec(parts.get("preamble")!)?.[1] ?? "";
    for (const module of ["goal", "compact", "rlm_heartbeat", "refine", "edit", "aside_browser", "agent_message"]) assert.ok(line.includes(`\`${module}\``), `${kind} names ${module}`);
    assert.match(parts.get("preamble")!, /Inspect a module with `help\(<skill>\)`/);
  }
  assert.equal(job.get("preamble"), (await partsOf(f, { conversation: 2, role: "work", file: "other" })).get("preamble"), "the list changes no line of the base prompt");
});

test("a skill from Prime's install folder is listed by a path a Prime release does not change", async () => {
  const f = fixture("paths");
  const link = join(f.agentDir, "pi-host", PRIME_SKILLS_LINK);
  const first = (await partsOf(f, { conversation: ROOT_CONVERSATION_ID, role: "work", file: "work" })).get("skills")!;
  const fromInstall = locationsOf(first).filter(path => !path.startsWith(join(f.agentDir, "skills")));
  assert.deepEqual(fromInstall.sort(), ["agent-message", "agent-observe", "attach-image", "edit", "refine"].map(name => join(link, name, "SKILL.md")).sort());
  assert.ok(!first.includes("/releases/"), "no line names the release folder");
  assert.equal(readlinkSync(link), f.bundled);
  assert.match(readFileSync(fromInstall[0]!, "utf8"), /^---\nname: /, "the listed path opens the skill's file");

  // A Prime update: the next request finds the new release folder, points the link there and sends the same list.
  const next = fixture("paths", "0.9.8-test.52-linux-x64-77aa");
  assert.notEqual(next.bundled, f.bundled);
  const second = (await partsOf(next, { conversation: ROOT_CONVERSATION_ID, role: "work", file: "work" })).get("skills")!;
  assert.equal(second, first);
  assert.equal(readlinkSync(link), next.bundled);

  // Where the link cannot be written, the list names the folder itself.
  const blocked = join(dir, "blocked");
  writeFileSync(blocked, "a file where the agent dir would be");
  assert.equal(primeSkillsLink(blocked, f.bundled), f.bundled);
  assert.deepEqual(atStablePaths([{ filePath: join(f.bundled, "edit", "SKILL.md") }, { filePath: "/skills/board/SKILL.md" }], blocked, f.bundled),
    [{ filePath: join(f.bundled, "edit", "SKILL.md") }, { filePath: "/skills/board/SKILL.md" }]);
});

test("the lists keep the loaded order, and a running context that holds the 26 gets the change as an update shorter than the list", async () => {
  const skills = [...AGENT_DIR_SKILLS, ...INSTALL_SKILLS].map(name => ({ name }));
  assert.deepEqual(listedSkills(skills, "comm").map(skill => skill.name), ["virev-design", "board", "wiki", "sw-factory", "refine-harness", "attach-image", "agent-observe", "agent-message"]);
  assert.deepEqual(listedSkills(skills, "work").map(skill => skill.name), skills.map(skill => skill.name).filter(name => !WORK_UNLISTED.has(name)));
  assert.deepEqual(listedSkills([...skills, { name: "new-skill" }], "work").at(-1), { name: "new-skill" }, "a skill loaded later is listed for a work thread until it is named");

  const f = fixture("running");
  const held = (await primeModules()).formatSkillsForPrompt((await primeResources(f.agentDir, f.cwd, f.bundled)).skills).slice(2);
  for (const name of [...AGENT_DIR_SKILLS, ...INSTALL_SKILLS]) assert.ok(namesOf(held).includes(name));
  for (const role of ["work", "comm"] as const) {
    const now = (await partsOf(f, { conversation: ROOT_CONVERSATION_ID, role, file: role })).get("skills")!;
    const update = skillsUpdate("skills", "skills list", held, now);
    assert.ok(update.length < now.length && update.length < held.length / 2, `${role}: the update is ${update.length} characters against a list of ${now.length}`);
    const gone = /No longer listed: ([^\n]+)\./.exec(update)?.[1]?.split(", ") ?? [];
    assert.deepEqual(gone.sort(), namesOf(held).filter(name => !namesOf(now).includes(name)).sort());
  }
});
