/**
 * The system prompt of a durable thread, built from the same sources and by the same code as a Prime chat's: Prime's own
 * `buildSystemPrompt` (prime-agent `core/system-prompt.js`), its resource loader for skills and AGENTS.md files, the legacy chat's
 * brief and poteto-mode line (`legacy/prime/user-history/src/chat-brief.ts`), its corrections block (`chat-corrections.ts`),
 * claude-rules' start-up rules (`packages/pi-claude-rules`) and Prime's harness digest code (`vendor/prime-harness.ts`). Nothing here retypes Prime's text,
 * so the two cannot drift; `docs/prime-pi-prompt-parity.md` maps every part and its gaps.
 *
 * The parts render as pi-durable sections in Prime's order. pi-ai joins sections with a blank line, so `preamble` through `context`
 * join to the start of the string Prime's builder returns for the same inputs, and `skills` is Prime's list cut to what the thread's
 * kind lists (`skill-lists.ts`); `rules` and `corrections` follow them, where
 * Prime sends the same texts as messages, and then `writing`, the unslop skill's text, which a Prime chat carries as the last guideline of its
 * poteto_mode tool, so `guidelines` leaves it out here to keep one copy (`writingStandard`).
 * A thread's root conversation gets the harness digest where Prime puts it, as a message before the turn's input (`prime-harness.ts`); a child
 * conversation still gets it as the `harness` section.
 *
 * A thread that belongs to an agent (an `agent.ref` doc in its root conversation, `agent-profile.ts`) differs in two ways, in every one of its
 * conversations: the agent's `brief.md` is one more Prime context file after the AGENTS.md files Prime's loader found, so Prime's builder
 * renders it in "# Project Context" and an edit reaches the next request; and the local harness store is the agent's, not the thread's.
 * A comm thread's root conversation also goes without the parts that guide coding (`commRoot`), and the root of an agent's job thread, such
 * as a duty or check-in job, reads a job's lines and corrections block in place of the chat's (`rootJobGuideline`). Every root of an agent's
 * thread goes without Prime's progress-update paragraph, and a comm root without three more lines of the base prompt (`baseCuts`).
 *
 * A new context differs from Prime's layout in one more way (`ownLast`): the lines of the base prompt that name the thread and its home, and
 * the agent's brief, leave `preamble` and `context` and render as the `thread` and `agent-brief` sections, and the corrections lines a job's
 * task picked leave its block for `corrections-task`. Every other section then reads the same in each thread at the home, and the request
 * sends those first, before a cache breakpoint (`cache-shape.ts` BOX_SECTIONS, HOME_SECTIONS). A context that began with Prime's layout
 * keeps it until its next compaction or its next cold request, which moves it (`primePrompt` moves).
 */
import { existsSync, opendirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { awayFromSource, inside, type Overlay, realOf, SOURCE_SKILLS } from "./fence.ts";
import type { Context } from "@earendil-works/chord/context";
import { bundledSkillsDir, primePackageDir } from "@sieun-pi/pi-family/paths";
import { defineExtension, GenerationTask, hook, LiveDoc, ROOT_CONVERSATION_ID, section, type ContextView, type ConversationId, type Extension, type Harness, type HookApi, type PromptInput } from "@earendil-works/pi-durable";
import { BRIEF_CORRECTIONS, CHAT_BRIEF, jobReplyGuideline, jobWorkLines, personaGuideline, skillBody, WRITING_SKILL, writingGuideline } from "../../../../legacy/prime/user-history/src/chat-brief.ts";
import { briefCorrections, commLedgerPrompt, jobLedgerPrompt, ledgerPrompt, parseLedger, type Ledger } from "../../../../legacy/prime/user-history/src/chat-corrections.ts";
import { hostRules } from "./scoped-rules.ts";
import { rulesFor } from "./global-rules.ts";
import { COMM_BRIEF } from "./room-post.ts";
import { WORK_BRIEF } from "./work-brief.ts";
import { agentHarnessDir, agentName, briefFile, conversationHarnessDir, globalHarnessOf, harnessSessionOf, threadAgent, type AgentRef } from "./agent-profile.ts";
import { BRIEF_SECTION, COLD_MS, coldAt, TASK_CORRECTIONS_SECTION, THREAD_SECTION } from "./cache-shape.ts";
import { skillsListText } from "./skill-lists.ts";
import { withFolderFiles, type ContextFile } from "./context-files.ts";
import { goalObjective } from "./goal.ts";
import { harnessDelivery, harnessDigest } from "./digest-worker.ts";
import { RlmChildDoc } from "./children.ts";
import { contextSummary } from "./context-summary.ts";
import { digestFlags, digestPrefix, HarnessDigestDoc, keptDeliveries, queryText, withDigests } from "./prime-harness.ts";
import { follower, holdsUpdates, UPDATED_SECTIONS, updateSection } from "./section-updates.ts";
import { getGlobalHarnessStateDir, HARNESS_DIGEST_SUFFIX } from "./vendor/prime-harness.ts";
import { ledgerRead } from "./own-ledger.ts";
import { jobDefaults } from "./models.ts";

/**
 * Which tools Prime's builder is told the session has. It gates the REPL parts of Prime's text on `ipython`.
 * `prime`: a Prime browser chat's tools, so the text is byte for byte what a Prime chat gets, including the parts about the
 * `ipython` REPL, `rlm.*` and Python skills that a pi thread does not have (the doc lists them). `pi`: the tools a pi thread has
 * (`read`, `bash`, `edit`, `write`), so Prime's builder leaves the REPL parts out as it does for a Prime session without ipython.
 */
export type PromptTools = "prime" | "pi";
export const PROMPT_TOOLS_ENV = "PI_HOST_PROMPT_TOOLS";
export const TOOLS: Record<PromptTools, { root: string[]; child: string[] }> = {
  // A browser chat's active tools (a capture's `tools`), and a chat job's: Prime's builder reads only ipython, bash and edit of them.
  prime: { root: ["ipython", "search_history", "chat_board", "tell_owner", "correction_add", "poteto_mode"], child: ["ipython", "job_reply", "poteto_mode"] },
  pi: { root: ["read", "bash", "edit", "write"], child: ["read", "bash", "edit", "write"] },
};

/** Section keys in the order they render. `preamble` stays first and keeps its old key, so a thread from before keeps its order. */
export const PRIME_SECTIONS = ["preamble", "delegation", "mcp", "guidance", "context", "skills"] as const;
export const EXTRA_SECTIONS = ["repo-skills", "rules", "harness", "corrections", "writing"] as const;
/**
 * The sections a context laid out shared first holds beside Prime's (`ownLast`), registered after the others so a context's stored order
 * holds them last of this extension's: the corrections lines a job's task picked, the agent's brief and the thread's lines.
 */
export { TASK_CORRECTIONS_SECTION };
export const TASK_CORRECTIONS_LEAD = "[corrections] The owner's corrections this job's task calls for, which bind it like the block above.";
export const OWN_SECTIONS = [TASK_CORRECTIONS_SECTION, BRIEF_SECTION, THREAD_SECTION] as const;
export type PromptKey = (typeof PRIME_SECTIONS)[number] | (typeof EXTRA_SECTIONS)[number] | (typeof OWN_SECTIONS)[number];
/**
 * Sections that keep the text a conversation first got, as Prime pins them: the chat brief (`pinnedBrief`), the corrections block and the
 * harness digest go in once per context. The others follow their files at each request: `context`, `skills`, `repo-skills`, `rules` and
 * `writing` send only what changed, in the update section after each (`section-updates.ts`), and the rest go again whole.
 */
export const PINNED_SECTIONS: ReadonlySet<PromptKey> = new Set(["guidance", "harness", "corrections"]);
/**
 * The section right after `corrections`: the ledger lines the conversation's pinned block lacks, under one lead sentence, and empty while
 * there are none. The block is pinned for the cached prefix, as Prime pins it, so a correction reached a running thread only with its next
 * context: on 11-30 the owner's c259 of 16:47Z was missing from fable auditor's work thread at 17:05Z, whose block was from its 16:28Z
 * compaction, and a quiet thread goes hours between compactions (#1128-api-portal-v2-dev p66; board step p462). pi-durable sends a changed
 * section alone as a system entry at the conversation's tail, so the block and everything cached before the tail stay as they were.
 */
export const NEW_CORRECTIONS_SECTION = "corrections-new";
export const NEW_CORRECTIONS_LEAD = "[corrections update] The owner recorded or reopened these corrections after the block above was sent, and they bind like the rest of it.";
/**
 * The lead of the ledger lines whose id the block above holds with other words. A ledger edit or merge rewords a line, and before 12-03 it
 * came under NEW_CORRECTIONS_LEAD beside the old line with no word on which binds: contact finder's work thread held 20 such ids among 35
 * new lines, and its c4 lines disagreed on whether a sign-in may go on For you (d10, 12-03).
 */
export const CHANGED_CORRECTIONS_LEAD = "[corrections update] These corrections changed wording after the block above was sent. Each line replaces the line with the same id there.";
const correctionId = (line: string): string | undefined => /^- (c\d+) /.exec(line)?.[1];
/** The rule lines of `current`, a corrections block built now, that `held`, the block a conversation shows, lacks. */
export function newCorrectionLines(held: string, current: string): string[] {
  const have = new Set(held.split("\n"));
  return current.split("\n").filter(line => line.startsWith("- ") && !have.has(line));
}
/** The `corrections-new` text for a conversation that shows `held`: the lead and each new line, or an empty string with none. */
export function newCorrectionsText(held: string, current: string): string {
  const heldIds = new Set(held.split("\n").map(correctionId));
  const lines = newCorrectionLines(held, current);
  const changed = lines.filter(line => heldIds.has(correctionId(line)));
  const added = lines.filter(line => !heldIds.has(correctionId(line)));
  return [...added.length ? [NEW_CORRECTIONS_LEAD, ...added] : [], ...changed.length ? [CHANGED_CORRECTIONS_LEAD, ...changed] : []].join("\n");
}

export interface PromptPart { key: PromptKey; text: string; source: string }

export interface PrimePromptInput {
  agentDir: string;
  cwd: string;
  /** Prime's "Conversation log:" line: the session file, here the thread's SQLite file. */
  messagesPath?: string;
  /** How deep the conversation sits under its thread's root: 0 for the root (a chat), 1 for its job, 2 for a job of that job. */
  depth: number;
  /** Whether the kernel lets the conversation call rlm.spawn (`spawnDepthLimit`); default yes. Without it Prime's builder leaves the spawn guide out. */
  spawns?: boolean;
  /** The root conversation of an agent's job that runs in its own thread, such as a duty or check-in job: a root that reads a job's lines and corrections block (`rootJobGuideline`). */
  rootJob?: boolean;
  /** The chat's name: a child's "spawned by" line and its job_reply guideline. */
  parentName?: string;
  /** The conversation that spawned a child, for its "spawned by" line where that is a job and not the thread: a job of a job names the job. */
  spawnedBy?: string;
  /** The session a child's job_reply guideline names for its scratch folder. */
  session?: string;
  tools?: PromptTools;
  /** Prime's bundled skills folder; default `bundledSkillsDir()`. */
  bundledSkillsDir?: string;
  /** The brief bullets; default the legacy chat's CHAT_BRIEF. A root's corrections block leaves out the rules these cite (`ledgerPrompt`). */
  brief?: readonly string[];
  /** The folder of the corrections ledger (`corrections.json`); default `chatDataDir(agentDir)`. */
  ledgerDir?: string;
  /** A test agent's own ledger copy, else its named file (`own-ledger.ts` `ledgerRead`), read in place of the one in `ledgerDir`. */
  ledgerFile?: string;
  /** The conversation's local harness store (`conversationHarnessDir`), merged over the global one in the digest. */
  harnessDir?: string;
  /** The global store the digest reads; default `<agentDir>/harness`, else a test agent's own (`globalHarnessOf`). */
  globalHarnessDir?: string;
  /** The thread's agent (`agentName`) when `harnessDir` is its store, which the digest shows as the agent's memory (`formatDigest`). */
  agent?: string;
  /** The thread's agent's `brief.md` (`briefFile`), rendered after the AGENTS.md files in "# Project Context". */
  agentBrief?: ContextFile;
  /** Leave out the parts Prime sends as messages: claude-rules, the harness digest and the corrections block. */
  primeOnly?: boolean;
  /**
   * Cut what differs between two threads at one home out of the shared parts and return it as parts of its own, after the others: the
   * lines that name the thread and its home, the agent's brief (`ownLast`) and the corrections lines a job's task picked (`extraParts`).
   */
  ownLast?: boolean;
  /** The root conversation of a comm thread, which gets the lean parts `commParts` names. */
  comm?: boolean;
  /** The root conversation of an agent's work thread. With `comm` and `rootJob` it marks the roots whose base prompt goes without Prime's lines for a user-facing chat (`baseCuts`). */
  work?: boolean;
  /** Keep the base prompt whole in an agent's root: a running context that shows Prime's lines keeps them until it moves (`conversationPromptInput`). */
  keepBase?: boolean;
  /** The base prompt a warm agent root shows: a cut whose first words it still holds waits until the context moves (`baseCuts`). */
  shownBase?: string;
  /** The Project Context a warm comm root shows: a repo AGENTS.md part it still holds stays until the context moves (`commRepoRules`). */
  shownContext?: string;
  /** More texts whose cited ids the corrections block leaves out beside the brief's: a work root's agent brief and role text (`workCites`). */
  cites?: readonly string[];
  /** Extra parts not to build, such as pinned ones a conversation already shows. */
  skip?: ReadonlySet<PromptKey>;
  /** The input of the turn the digest goes with, which ranks its entries as Prime's digest at that turn does. */
  query?: string;
  /** A job's task, the first input of its conversation, which picks the brief-dependent lines of its corrections block (`jobLedgerPrompt`). */
  task?: string;
  /** A test agent's checkout copies (`fence.ts` `Overlay`): a cwd in a real checkout reads its AGENTS.md, skills and rules from the copy. */
  overlays?: readonly Overlay[];
  /** A test agent's thread: away from sieun-pi its prompt lists none of `SOURCE_SKILLS` (fence.ts `awayFromSource`). */
  test?: boolean;
}

/**
 * Where the prompt reads the cwd's files, and the way back: for a cwd inside an overlaid checkout, the same folder in the copy, and a
 * function that names a copy path by its real one, the path the agent's fence shows the copy at. Else the cwd and no change.
 */
export function overlaidCwd(cwd: string, overlays: readonly Overlay[] = []): { cwd: string; back: (text: string) => string } {
  const target = realOf(resolve(cwd));
  for (const pair of overlays) {
    const o = { real: realOf(pair.real), copy: realOf(pair.copy) };
    if (inside(target, o.real)) return { cwd: join(o.copy, relative(o.real, target)), back: text => text.split(o.copy).join(o.real) };
  }
  return { cwd, back: text => text };
}

/** The resources with each copy path in a string field named by its real path (`overlaidCwd`). */
function backOf<T extends object>(value: T, back: (text: string) => string): T {
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, typeof field === "string" ? back(field) : field])) as T;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Prime's own code, from the prime-agent package this repo installs. Its `exports` names only the index, which lacks
// buildSystemPrompt, so the modules are loaded by their path next to the index. Its harness code is older than the releases the daemon
// runs, so the digest comes from `vendor/prime-harness.ts`, copied from the source of the running release.

interface Skill { name: string; filePath: string; disableModelInvocation?: boolean; python?: { importName: string } }
interface PrimeModules {
  buildSystemPrompt(options: Record<string, unknown>): string;
  formatSkillsForPrompt(skills: Skill[]): string;
  loadSkillsFromDir(options: { dir: string; source: string }): { skills: Skill[] };
  DefaultResourceLoader: new (options: Record<string, unknown>) => { reload(): Promise<void>; getSkills(): { skills: Skill[] }; getAgentsFiles(): { agentsFiles: ContextFile[] } };
}
let modules: Promise<PrimeModules> | undefined;
export function primeModules(): Promise<PrimeModules> {
  modules ??= (async () => {
    const index = import.meta.resolve("prime-agent");
    const load = (path: string) => import(new URL(path, index).href) as Promise<Record<string, unknown>>;
    const [prompt, loader, skills] = await Promise.all([load("./core/system-prompt.js"), load("./core/resource-loader.js"), load("./core/skills.js")]);
    return { ...prompt, ...loader, ...skills } as unknown as PrimeModules;
  })();
  return modules;
}

export { bundledSkillsDir, primePackageDir };

/** The legacy chat's data dir that holds the corrections ledger: AGENT_CHAT_SHARED_DIR, AGENT_CHAT_DATA_DIR, then `<agentDir>/browser-chat`. */
export function chatDataDir(agentDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.AGENT_CHAT_SHARED_DIR || env.AGENT_CHAT_DATA_DIR || join(agentDir, "browser-chat"));
}

// ---------------------------------------------------------------------------------------------------------------------------
// Skills and context files, loaded by Prime's resource loader and kept until one of the files it read changes.

interface Resources { skills: Skill[]; repoSkills: Skill[]; contextFiles: ContextFile[]; mcpServers: string[]; writing?: ContextFile }

/** Each `.agents/skills` folder from the cwd up to its git root, nearest first: the folders Prime's loader takes a repo's skills from. */
function repoSkillDirs(cwd: string): string[] {
  const dirs: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    dirs.push(join(dir, ".agents", "skills"));
    if (existsSync(join(dir, ".git"))) return dirs.filter(path => existsSync(path));
    if (dirname(dir) === dir) return existsSync(dirs[0]!) ? [dirs[0]!] : [];
  }
}

/**
 * The cwd repo's skills that Prime's loader left out of `listed`, which happens when the repo's own Prime settings hide them:
 * auto-sns-agent's `.prime/agent/settings.json` has held `"!../../.agents/skills/**"` since 2fc6257458 (10-15), so none of its 19 skills
 * reached a pi thread's list. Of API portal's 51 UI job prompts from 11-27 to 11-30, 0 listed a repo skill, and in
 * the p432 blind runs 0 of 3 fresh agents at home in that repo opened a repo skill on a plan ask (~/work/designer-question/B.md).
 */
function unlistedRepoSkills(prime: PrimeModules, cwd: string, listed: readonly Skill[]): Skill[] {
  const names = new Set(listed.map(skill => skill.name));
  const paths = new Set(listed.map(skill => skill.filePath));
  const out: Skill[] = [];
  for (const dir of repoSkillDirs(cwd)) {
    for (const skill of prime.loadSkillsFromDir({ dir, source: "project" }).skills) {
      if (skill.disableModelInvocation || names.has(skill.name) || paths.has(skill.filePath)) continue;
      names.add(skill.name);
      out.push(skill);
    }
  }
  return out;
}

/**
 * Prime runs as a Bun binary, whose readdir returns entries in directory order, while Node's sorts them by name. Prime's
 * skills list follows that order, so the loaded skills are put back in it: a walk of each skills folder in directory order
 * (`opendir` does not sort), descending like Prime's loader until a folder holds a SKILL.md.
 */
function directoryOrder(dir: string, out: string[]): void {
  const entries: { name: string; dir: boolean; file: boolean }[] = [];
  try {
    const handle = opendirSync(dir);
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        if (entry.isSymbolicLink()) {
          const stat = statSync(join(dir, entry.name), { throwIfNoEntry: false });
          if (!stat) continue;
          isDir = stat.isDirectory();
          isFile = stat.isFile();
        }
        entries.push({ name: entry.name, dir: isDir, file: isFile });
      }
    } finally {
      handle.closeSync();
    }
  } catch {
    return;
  }
  if (entries.some(entry => entry.name === "SKILL.md" && entry.file)) {
    out.push(join(dir, "SKILL.md"));
    return;
  }
  for (const entry of entries) if (entry.dir && !entry.name.startsWith(".") && entry.name !== "node_modules") directoryOrder(join(dir, entry.name), out);
}

export function inDirectoryOrder<T extends { filePath: string }>(skills: readonly T[], roots: readonly string[]): T[] {
  const out = [...skills];
  // Each root's skills are put in its directory order within the places they hold, so the loader's order of roots stays.
  for (const root of roots) {
    const order: string[] = [];
    directoryOrder(root, order);
    const rank = new Map(order.map((path, index) => [path, index]));
    const slots = out.flatMap((skill, index) => (rank.has(skill.filePath) ? [index] : []));
    const sorted = slots.map(index => out[index]!).sort((a, b) => rank.get(a.filePath)! - rank.get(b.filePath)!);
    slots.forEach((slot, at) => { out[slot] = sorted[at]!; });
  }
  return out;
}

/** Every file whose change would change the loaded resources: settings, the skill folders and files, and each AGENTS.md candidate. */
function watchedPaths(agentDir: string, cwd: string, bundled: string, skills: readonly Skill[]): string[] {
  const paths = [join(agentDir, "settings.json"), join(agentDir, "skills"), bundled, join(cwd, ".prime"), join(cwd, ".agents"), join(homedir(), ".agents", "skills"), ...repoSkillDirs(cwd)];
  for (const skill of skills) paths.push(skill.filePath, dirname(skill.filePath));
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    for (const name of ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]) paths.push(join(dir, name));
    if (dirname(dir) === dir) break;
  }
  for (const name of ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]) paths.push(join(agentDir, name));
  return paths;
}
const stampOf = (paths: readonly string[]): string => paths.map(path => {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? `${stat.mtimeMs}:${stat.size}` : "-";
}).join("|");

const loaded = new Map<string, { paths: string[]; stamp: string; resources: Resources }>();

/**
 * Prime's skills, context files and MCP servers for one cwd, read again only when a file it read changed. The context files are Prime's
 * loader's plus the CLAUDE.md beside each AGENTS.md it took, which Prime's loader leaves out (`context-files.ts`).
 */
export async function primeResources(agentDir: string, cwd: string, bundled: string): Promise<Resources> {
  const key = `${agentDir}\0${cwd}\0${bundled}`;
  const kept = loaded.get(key);
  if (kept && stampOf(kept.paths) === kept.stamp) return kept.resources;
  const prime = await primeModules();
  const loader = new prime.DefaultResourceLoader({ cwd, agentDir, bundledSkillsDir: bundled, noExtensions: true, noPromptTemplates: true, noThemes: true });
  await loader.reload();
  const skills = inDirectoryOrder(loader.getSkills().skills, [join(agentDir, "skills"), bundled, join(homedir(), ".agents", "skills"), join(cwd, ".agents", "skills"), join(cwd, ".prime", "skills")]);
  const writing = writingStandard(skills);
  const repoSkills = unlistedRepoSkills(prime, cwd, skills);
  const resources: Resources = { skills, repoSkills, contextFiles: withFolderFiles(loader.getAgentsFiles().agentsFiles), mcpServers: mcpServers(agentDir), ...(writing ? { writing } : {}) };
  const paths = watchedPaths(agentDir, cwd, bundled, [...skills, ...repoSkills]);
  loaded.set(key, { paths, stamp: stampOf(paths), resources });
  return resources;
}

/** Prime's enabled generic MCP servers: the servers in settings.json, as its MCP manager lists them once configured. */
function mcpServers(agentDir: string): string[] {
  try {
    const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as { mcpServers?: Record<string, { enabled?: boolean; disabled?: boolean }> };
    return Object.entries(settings.mcpServers ?? {}).filter(([name, server]) => /^[A-Za-z0-9_-]+$/.test(name) && server?.enabled !== false && server?.disabled !== true)
      .map(([name]) => name).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// The parts.

/**
 * The guideline of an agent's job that runs in its own thread: how it reports, then the lines every job gets (`jobWorkLines`). It is a root
 * conversation, so a chat job's line, which sends the report to `receiver_role="parent"`, names a parent it does not have. apps/chat starts
 * a duty or check-in job with a brief that asks for send_message and passes each message the job sends, in any turn, to the agent's work
 * thread (apps/chat/server/boards.ts `relaySends`). A thread that starts a job with rlm.create_session is its sibling.
 */
export function rootJobGuideline(agent: string, session: string): string[] {
  return [`You are a job of the agent${agent ? ` ${agent}` : ""}, in a thread of your own. No conversation is your parent, so \`receiver_role="parent"\` reaches nobody. ` +
    "When you finish, fail or get blocked, report the way your brief says, and lead the report with the answer. " +
    "A duty or check-in brief asks for send_message: the chat server passes each message you send with it, in any turn, to the agent's work thread, and your final text stays in this job. " +
    "A job that another thread started with rlm.create_session reports to the thread its brief names, with " +
    "`await agent_message.send(report, receiver_role=\"sibling\", receiver_name=<that thread's name>)`. " +
    "Do not message the owner from this job: put what needs him in your report or on a For you todo.", ...jobWorkLines(session)];
}

/**
 * Prime's promptGuidelines for the session: a chat's board brief and poteto-mode line, or a job's report line and poteto-mode line, a chat
 * job's (`jobReplyGuideline`) for a child and `rootJobGuideline` for an agent's job in its own thread. A comm thread's root gets its brief
 * with no poteto-mode line, since that skill is a playbook for code work (`commRoot`).
 */
export function guidelines(input: Pick<PrimePromptInput, "agentDir" | "depth" | "parentName" | "session" | "brief" | "rootJob" | "agent" | "comm">): string[] {
  const persona = personaGuideline(join(input.agentDir, "skills", "poteto-mode", "SKILL.md"));
  if (input.rootJob) return [...rootJobGuideline(input.agent ?? "", input.session ?? ""), ...persona ? [persona] : []];
  if (input.depth === 0) return [...input.brief ?? CHAT_BRIEF, ...persona && !input.comm ? [persona] : []];
  return [...jobReplyGuideline({ chat: input.parentName ?? "", root: false }, input.session ?? ""), JOB_UNITS_LINE, ...persona ? [persona] : []];
}

/**
 * What a job inside a thread is told about the units and containers it starts, which pi-host stops when the job finishes or is removed
 * (`thread-units.ts`). Without it a job that starts a release in a unit and reports at once would lose the release mid-way.
 */
export const JOB_UNITS_LINE = "pi-host stops each `systemd-run` unit and `docker run` container you start when this job finishes or is removed, " +
  "which is never at a turn's end while a `bash()` handle, a subagent or a `board.wake` of yours is still out. " +
  "Start one that must run on after your last report, such as a release, as `UNIT_OUTLIVES_JOB='<why>' systemd-run ...`, and name it in your report.";

const SPLIT_ERROR = "Prime's prompt layout changed; sent as one section";

/**
 * Prime's base prompt lines that an agent's root conversation goes without, as `room-post.ts` cuts Prime's tell_owner text: each cut names
 * Prime's exact words and throws when they are gone, so a change of Prime's text fails the tests instead of letting a cut line back in.
 * Prime writes them for a root that talks with its user, and in an agent's thread nobody reads that root's own text. A comm thread posts with
 * tell_owner and ends a turn with no text, a work thread reports to a comm thread, and a duty or check-in job reports with send_message, so
 * each root had a line that took the progress paragraph back: d10 on 12-02 found it in the comm, work and duty-job prompts it read
 * (~/work/d10-261202). A comm thread also changes no file and starts no thread, so it goes without the final-answer line, the `edit` skill
 * line and the `rlm.create_session` paragraph. A Prime chat and a chat's job keep every line.
 */
interface BaseCut { from: string; to: string; when?: (at: { tools: readonly string[]; skills: readonly Skill[] }) => boolean }
const ipythonOnly = ({ tools }: { tools: readonly string[] }): boolean => tools.includes("ipython");
/** USER_PROGRESS_PROMPT of prime-agent `core/prompts/rlm.js`, with the blank line after it. */
const PROGRESS_CUT: BaseCut = { from: "As the user-facing root agent, when work follows a plan", to: "Use simplified technical English by default" };
const COMM_CUTS: readonly BaseCut[] = [
  { from: "\nWhen you are done, stop calling tools and state your final answer.", to: "\n" },
  PROGRESS_CUT,
  // Prime writes the line when the kernel has the `edit` Python skill.
  { from: "\nFor targeted existing-file edits, prefer the pre-imported async `edit` skill", to: "\n",
    when: at => ipythonOnly(at) && at.skills.some(skill => !skill.disableModelInvocation && skill.python?.importName === "edit") },
  { from: "\n\nFrom a daemon-backed depth-0 session, use `await rlm.create_session(", to: "\n", when: ipythonOnly },
  // In the 14 days to 12-03, 94 comm threads ran 0 `rlm.spawn(`, 0 `refine.run(`, 0 `uv pip install` and 0 skill, subagent or prompt note
  // writes in 7,893 replies, and 427 `rlm.harness` memory calls, so the memory calls stay (~/work/d10-261203/dm-comm-api-portal-measure.py).
  { from: "\nWhen delegation is available and useful", to: "\n" },
  { from: "\nInstall additional packages with `uv pip install", to: "\n", when: ipythonOnly },
  { from: ", `rlm.harness.create_skill(...)`", to: " and `rlm.harness.overview()`", when: ipythonOnly },
  { from: " Continual harness skill entries are Python REPL skills", to: " Do not invent non-native wrappers", when: ipythonOnly },
  { from: "\n\nTreat continual harness refinement as a small", to: "\n",
    when: at => ipythonOnly(at) && at.skills.some(skill => !skill.disableModelInvocation && skill.python?.importName === "refine") },
];

/**
 * Prime's base prompt sentences that are false in pi-host, each swapped whole for what pi-host does, and each throwing when Prime's words
 * are gone, as a cut does. Prime's child inherits its parent's model, while pi-host starts every job on the host's job default whatever
 * its parent runs (`rlm.ts`, models.ts `jobDefaults`): agent factory's jobs made 218 spawns with no `model=` from 12-01 to 12-04, and
 * each one ran Opus 5.5 high under a Fable 5.2 thread whose prompt said it would inherit Fable. Prime's memory calls are local to a session,
 * while in an agent's thread they write to the agent's store, which every thread and job of the agent reads (`agentHarnessDir`), as its
 * digest says (d10, 12-04, ~/work/d10-261204/job-agent-factory.md findings 3 and 7). A Prime chat keeps Prime's memory line, since its
 * store is its own. A warm context that still shows Prime's sentence keeps it until it moves, as `baseCuts` keeps a line.
 */
export const SPAWN_MODEL_LINE = "A child inherits your model. If a different model is explicitly requested, use `await rlm.find_models(...)` and an exact returned " +
  "selector. An unavailable requested model fails spawn; decide whether to retry or omit `model`. Children also inherit your thinking level; " +
  "the `thinking` option overrides it with any level the resolved child model supports, and an unsupported level fails spawn.";
export const MEMORY_SCOPE_LINE = "CRUD calls are local to this Prime Agent session by default:";
interface BaseSwap { from: string; to: string }

export function baseSwaps(input: Pick<PrimePromptInput, "agentDir" | "agent" | "comm" | "spawns" | "shownBase">, tools: readonly string[]): readonly BaseSwap[] {
  if (!tools.includes("ipython")) return [];
  const { model, thinkingLevel } = jobDefaults(input.agentDir);
  const swaps: BaseSwap[] = [
    // Prime writes the spawn paragraph only when the builder's `allowRecursion` is set (`primePromptParts`).
    ...!input.comm && (input.spawns ?? true) ? [{ from: SPAWN_MODEL_LINE, to: `A child starts on this host's job default, \`${model.provider}/${model.modelId}\` at ` +
      `${thinkingLevel} thinking, whatever model you run. To start it on another model, pass \`model\` an exact selector from ` +
      "`await rlm.find_models(...)`, and pass `thinking` to change the level. A model the catalog lacks fails spawn." }] : [],
    ...input.agent ? [{ from: MEMORY_SCOPE_LINE, to: "Calls without `global_=True` write to your agent's own memory, which all its threads and jobs read:" }] : [],
  ];
  const shown = input.shownBase;
  return shown === undefined ? swaps : swaps.filter(swap => !shown.includes(swap.from));
}

/** `text` with each swap's `from` replaced by its `to`. */
export function swapBase(text: string, swaps: readonly BaseSwap[]): string {
  return swaps.reduce((out, { from, to }) => {
    const start = out.indexOf(from);
    if (start < 0) throw new Error(`prime-prompt: Prime's base prompt no longer holds "${from}"`);
    return out.slice(0, start) + to + out.slice(start + from.length);
  }, text);
}

/** The cuts of `input`'s base prompt: none for a Prime chat, a chat's job or a context that keeps its base prompt whole. */
export function baseCuts(input: Pick<PrimePromptInput, "depth" | "comm" | "work" | "rootJob" | "keepBase" | "shownBase">): readonly BaseCut[] {
  if (input.depth !== 0 || input.keepBase) return [];
  const cuts = input.comm ? COMM_CUTS : input.work || input.rootJob ? [PROGRESS_CUT] : [];
  // A warm context keeps each line its base prompt still shows, so a cut added later reaches it only when it moves.
  const shown = input.shownBase;
  return shown === undefined ? cuts : cuts.filter(cut => !shown.includes(cut.from));
}

/** `text` without each cut's span: from its `from` up to its `to` (not included, or the end of the text when `to` is a line break it lacks). */
export function cutBase(text: string, cuts: readonly BaseCut[], at: { tools: readonly string[]; skills: readonly Skill[] }): string {
  return cuts.reduce((out, { from, to, when }) => {
    if (when && !when(at)) return out;
    const start = out.indexOf(from);
    if (start < 0) throw new Error(`prime-prompt: Prime's base prompt no longer holds "${from.trim()}"`);
    const found = out.indexOf(to, start + from.length);
    const end = found >= 0 ? found : to === "\n" ? out.length : -1;
    if (end < 0) throw new Error(`prime-prompt: Prime's base prompt no longer holds "${to}" after "${from.trim()}"`);
    return out.slice(0, start) + out.slice(end);
  }, text);
}

/**
 * A work root's texts whose cited ids its corrections block leaves out beside the work brief's: the agent's brief and the role text, as the
 * root's agent holds it (`applyAgentRole`), since that text names the platform agent that only apps/chat knows.
 */
export function workCites(ref: AgentRef, roleText: string | undefined): string[] {
  return [briefFile(ref)?.content ?? "", roleText ?? ""];
}

/**
 * The parts of a repo's AGENTS.md that bind only a thread that changes files, which a comm thread goes without: auto-sns-agent's "After
 * code changes" steps (ruff, ty, pytest, vitest, `pnpm -C apps/<app> check`, `install.mjs`, `pnpm convex:dev`), up to the next `## `
 * heading, and the block Convex writes between its two markers. In the 14 days to 12-04, the 94 comm threads ran none of those commands
 * in 759 `bash()` commands, while the two parts were 1,483 characters of each auto-sns-agent comm context (d10,
 * ~/work/d10-261204/room-comm-seo.md). Each cut runs from its `from` up to its `to`, and through it when `through` is set. A file that
 * lacks a part, or holds one with no end, keeps its text: a throw here would stop every comm thread at that home on an edit in another
 * repo, so the test that reads the real auto-sns-agent and sieun-pi files is what fails when an anchor is gone.
 */
export interface RepoCut { from: string; to: string; through?: boolean }
export const AUTO_SNS_AGENT_CUTS: readonly RepoCut[] = [
  { from: "\n## After code changes\n", to: "\n## " },
  { from: "\n<!-- convex-ai-start -->", to: "<!-- convex-ai-end -->\n", through: true },
];
/**
 * sieun-pi's parts that bind only a thread that changes files: the build commands and the pi-pool install, the commit, release and pi-host
 * install paragraphs, and everything from the third-party skill line to the end (publishing, the private-index commit steps, the git
 * hooks). The rules on the supervisor, the live chat process and soft caps stay. In the 29 comm threads at sieun-pi (agent factory, fable
 * auditor, knowledge manager), 0 of 962 ipython calls up to 12-05 ran a commit, push, release, install, test or build, and the six that
 * named one handed it to the work thread in a task, while the three parts were 3,088 of the file's 5,337 characters (d10,
 * ~/work/d10-261205/dm-comm-fable-auditor.md).
 */
export const SIEUN_PI_CUTS: readonly RepoCut[] = [
  { from: "\nUse the root commands `npm run check`", to: "\nEvery box runs `components/prime-sync`" },
  { from: "\nWorkers own disjoint directories.", to: "\nNever kill the Prime Agent supervisor" },
  { from: "\nTo install a third-party skill the owner names", to: "files on purpose` in its message.\n", through: true },
];
export const COMM_REPO_CUTS: readonly RepoCut[] = [...AUTO_SNS_AGENT_CUTS, ...SIEUN_PI_CUTS];

/**
 * A repo AGENTS.md as a comm root reads it: without each part of `COMM_REPO_CUTS`, but for a part the context's Project Context still
 * shows (`shown`), so a warm context keeps the bytes its cache holds until it moves, as `baseCuts` keeps a base prompt line.
 */
export function commRepoRules(text: string, shown?: string): string {
  return COMM_REPO_CUTS.reduce((out, { from, to, through }) => {
    const start = out.indexOf(from);
    const end = start < 0 || shown?.includes(from) ? -1 : out.indexOf(to, start + from.length);
    return end < 0 ? out : out.slice(0, start) + out.slice(through ? end + to.length : end);
  }, text);
}

/**
 * A comm root's context files: no CLAUDE.md, the global rules file with only the rules a comm thread reads (`global-rules.ts`), and each
 * repo AGENTS.md without the parts that bind only a thread that changes files (`commRepoRules`).
 */
function commContextFiles(files: readonly ContextFile[], agentDir: string, shown?: string): ContextFile[] {
  const global = join(agentDir, "AGENTS.md");
  return files.filter(file => !CLAUDE_MD.test(file.path)).map(file => ({
    ...file, content: file.path === global ? rulesFor(file.content, file.path, "comm") : commRepoRules(file.content, shown),
  }));
}

/**
 * Prime's system prompt for the input, cut into its parts. Each part after the first is the text Prime appends after a blank line,
 * so `parts.map(p => p.text).join("\n\n")` is the builder's string but for the `skills` part, which lists what the thread's kind lists.
 * Should Prime's layout ever not cut this way, the whole prompt is one `preamble` part, still exact.
 */
export async function primePromptParts(input: PrimePromptInput): Promise<PromptPart[]> {
  const prime = await primeModules();
  const bundled = input.bundledSkillsDir ?? bundledSkillsDir();
  const at = overlaidCwd(input.cwd, input.overlays);
  const loaded = await primeResources(input.agentDir, at.cwd, bundled);
  const read = input.test && awayFromSource(input.cwd, input.overlays) ? { ...loaded, skills: loaded.skills.filter(skill => !SOURCE_SKILLS.includes(skill.name)) } : loaded;
  const resources = at.cwd === input.cwd ? read : {
    ...read, skills: read.skills.map(skill => backOf(skill, at.back)), repoSkills: read.repoSkills.map(skill => backOf(skill, at.back)),
    contextFiles: read.contextFiles.map(file => ({ ...file, path: at.back(file.path) })), ...(read.writing ? { writing: { ...read.writing, path: at.back(read.writing.path) } } : {}),
  };
  const tools = TOOLS[input.tools ?? "prime"][input.depth === 0 ? "root" : "child"];
  const options = {
    cwd: input.cwd,
    messagesPath: input.messagesPath,
    skills: resources.skills,
    contextFiles: [...input.comm ? commContextFiles(resources.contextFiles, input.agentDir, input.shownContext) : resources.contextFiles, ...input.agentBrief ? [input.agentBrief] : []],
    selectedTools: tools,
    promptGuidelines: guidelines(input),
    // A comm thread's root gets no spawn guide (`commRoot`).
    allowRecursion: !input.comm && (input.spawns ?? true),
    rlmDepth: input.depth,
    ...(input.depth > 0 ? { rlmParentAgent: input.spawnedBy || input.parentName || undefined } : {}),
    // No thread gets Prime's "Generic MCP Connections" section: it tells a thread to call `mcp.call_tool("aside", ...)`, which the
    // aside-browser skill forbids, and jobs made 0 such calls in 3,203 from 11-20 to 12-03 (d10, ~/work/d10-261203/proposals.md).
    genericMcpServers: [],
  };
  const full = prime.buildSystemPrompt(options);
  // Prime's text is built from every loaded skill, so the base prompt names each Python import the kernel has. The `skills` part then
  // lists what the thread's kind lists (`skill-lists.ts`): one list for a comm root, one for a work root, a job and a duty job.
  const listed = skillsListText(prime.formatSkillsForPrompt, resources.skills, { kind: input.comm ? "comm" : "work", agentDir: input.agentDir, bundled });
  const cuts = baseCuts(input);
  const swaps = baseSwaps(input, tools);
  // Both builds `ownLast` compares lose and swap the same lines, so the lines that differ are still the thread's own.
  const lean = (parts: PromptPart[]): PromptPart[] => cuts.length || swaps.length
    ? parts.map(part => part.key === "preamble" ? { ...part, text: swapBase(cutBase(part.text, cuts, { tools, skills: resources.skills }), swaps) } : part) : parts;
  const split = lean(splitParts(prime, options, full, tools)).flatMap((part): PromptPart[] =>
    part.key !== "skills" ? [part] : listed ? [{ ...part, text: listed, source: "prime-agent formatSkillsForPrompt over the loaded skills the thread's kind lists (skill-lists.ts)" }] : []);
  const other = { ...options, cwd: NO_THREAD, messagesPath: NO_THREAD, ...(input.depth > 0 ? { rlmParentAgent: NO_THREAD } : {}), contextFiles: input.agentBrief ? options.contextFiles.slice(0, -1) : options.contextFiles };
  const { shared, own } = input.ownLast ? ownLast(split, lean(splitParts(prime, other, prime.buildSystemPrompt(other), tools))) : { shared: split, own: [] };
  if (input.primeOnly) return [...shared, ...own];
  const extra = await extraParts(input, tools, resources, prime);
  const isOwn = (part: PromptPart): boolean => (OWN_SECTIONS as readonly string[]).includes(part.key);
  return [...shared, ...extra.filter(part => !isOwn(part)), ...extra.filter(isOwn), ...own];
}

/**
 * The `repo-skills` section: the cwd repo's skills that Prime's list lacks, as Prime's own formatter lists a skill, under a line that
 * says whose they are. A Prime chat in the same repo does not get it (docs/prime-pi-prompt-parity.md lists the difference).
 */
export function repoSkillsSection(prime: Pick<PrimeModules, "formatSkillsForPrompt">, skills: readonly Skill[]): string | undefined {
  const formatted = prime.formatSkillsForPrompt([...skills]);
  const at = formatted.indexOf("<available_skills>");
  if (at < 0) return undefined;
  const root = dirname(skills[0]!.filePath).replace(/\/\.agents\/skills(?:\/.*)?$/, "");
  return `# Repo skills\n\nThe skills of the repo at ${root}, listed like the skills above. Open the one whose description matches the task before you plan or build, ` +
    `and read it to its end.\n\n${formatted.slice(at)}`;
}

function splitParts(prime: PrimeModules, options: Record<string, unknown> & { skills: Skill[] }, full: string, tools: readonly string[]): PromptPart[] {
  const skills = (tools.includes("ipython") || tools.includes("bash")) && options.skills.length > 0 ? prime.formatSkillsForPrompt(options.skills) : "";
  const bare = prime.buildSystemPrompt({ ...options, promptGuidelines: [], contextFiles: [] });
  const guided = prime.buildSystemPrompt({ ...options, contextFiles: [] });
  const head = bare.slice(0, bare.length - skills.length);
  const guidance = guided.slice(head.length, guided.length - skills.length);
  const context = full.slice(head.length + guidance.length, full.length - skills.length);
  const mcpAt = head.indexOf("\n\n# Generic MCP Connections\n\n");
  const delegationAt = head.indexOf("\n\n# Delegating to sub-agents\n\n");
  const baseEnd = [delegationAt, mcpAt].filter(at => at >= 0)[0] ?? head.length;
  const raw: [PromptKey, string, string][] = [
    ["preamble", head.slice(0, baseEnd), "prime-agent buildRlmPrompt (core/prompts/rlm.js)"],
    ["delegation", delegationAt >= 0 ? head.slice(delegationAt, mcpAt >= 0 ? mcpAt : head.length) : "", "prime-agent buildSubagentGuidance"],
    ["mcp", mcpAt >= 0 ? head.slice(mcpAt) : "", "prime-agent formatGenericMcpGuidance, settings.json mcpServers"],
    ["guidance", guidance, "Additional Guidance: chat-brief.ts CHAT_BRIEF or jobReplyGuideline, and personaGuideline"],
    ["context", context, "Project Context: Prime's loadProjectContextFiles, plus each CLAUDE.md beside an AGENTS.md (context-files.ts)"],
    ["skills", skills, "prime-agent formatSkillsForPrompt over Prime's loaded skills"],
  ];
  const whole: PromptPart[] = [{ key: "preamble", text: full, source: SPLIT_ERROR }];
  if (!bare.endsWith(skills) || !full.startsWith(head + guidance) || !full.endsWith(skills) || !guided.startsWith(head)) return whole;
  const parts: PromptPart[] = [];
  for (const [key, text, source] of raw) {
    if (!text) continue;
    if (parts.length > 0 && !text.startsWith("\n\n")) return whole;
    parts.push({ key, text: parts.length > 0 ? text.slice(2) : text, source });
  }
  return parts.map(part => part.text).join("\n\n") === full ? parts : whole;
}

/** A folder, thread file and thread name no thread has, for the second build `ownLast` reads. */
const NO_THREAD = "<no thread>";

/**
 * `parts` for a context laid out shared sections first (`cache-shape.ts` sharedFirst), as the parts every thread at the home gets and the
 * thread's own: the lines of `preamble` that name the thread and its home, and the agent's brief at the end of `context`, are cut out and
 * come back as the THREAD_SECTION and BRIEF_SECTION parts. `other` is the same build for another thread in another folder with no agent
 * brief: the lines where the two preambles differ are the thread's, and what `context` holds past the other's is the brief. So no text of
 * Prime's is retyped here, and each cut text goes out whole. A part that does not cut this way stays as it is. Both own parts are always
 * returned, empty when nothing was cut, so their keys hold their place in the context from its first request and a brief written later
 * changes one section.
 */
function ownLast(parts: PromptPart[], other: PromptPart[]): { shared: PromptPart[]; own: PromptPart[] } {
  const textOf = (list: PromptPart[], key: PromptKey): string => list.find(part => part.key === key)?.text ?? "";
  const lines = textOf(parts, "preamble").split("\n");
  const others = textOf(other, "preamble").split("\n");
  const named = lines.length === others.length ? lines.filter((line, at) => line !== others[at]) : [];
  const context = textOf(parts, "context");
  const shared = textOf(other, "context");
  const brief = context.startsWith(shared) ? context.slice(shared.length) : "";
  const kept = parts.flatMap((part): PromptPart[] => {
    if (part.key === "preamble" && named.length > 0) return [{ ...part, text: lines.filter((line, at) => line === others[at]).join("\n") }];
    if (part.key === "context" && brief) return shared ? [{ ...part, text: shared }] : [];
    return [part];
  });
  return { shared: kept, own: [
    { key: BRIEF_SECTION, text: brief, source: "the agent's brief.md as Prime's builder renders a context file, cut off the end of Project Context (Prime: inside it)" },
    { key: THREAD_SECTION, text: named.join("\n"), source: "the lines of prime-agent buildRlmPrompt that name the working directory, the thread's file and a job's parent (Prime: inside the base prompt)" },
  ] };
}

/** The parts Prime sends as messages rather than in its system prompt, in the order they reach the model there, then the unslop skill's text. */
async function extraParts(input: PrimePromptInput, tools: readonly string[], { skills, repoSkills, writing }: Resources, prime: PrimeModules): Promise<PromptPart[]> {
  const out: PromptPart[] = [];
  // A comm thread's root opens no file, so it goes without the list.
  const repo = input.comm || input.skip?.has("repo-skills") || repoSkills.length === 0 ? undefined : repoSkillsSection(prime, repoSkills);
  if (repo) out.push({ key: "repo-skills", text: repo, source: "prime-agent loadSkillsFromDir and formatSkillsForPrompt over the cwd repo's .agents/skills that Prime's list lacks (Prime: absent)" });
  // claude-rules' context hook puts the cwd repo's unscoped .claude/rules first in every request.
  let rules: string | null = null;
  try {
    // The host's one claude-rules (`scoped-rules.ts`), which reads a rule file again once it changes. Since 5ae38e2c its constructor takes the
    // home that holds the user rules; without it `startup` threw and every thread lost its rules section until 11-20.
    const at = overlaidCwd(input.cwd, input.overlays);
    const text = hostRules().startup(at.cwd).text;
    rules = text && at.back(text);
  } catch {
    rules = null;
  }
  if (rules && !input.comm && !input.skip?.has("rules")) out.push({ key: "rules", text: rules, source: "packages/pi-claude-rules SessionRules.startup (Prime: first user message)" });
  // Prime's harness digest at a session's first turn: the global store merged with the session's local one, ranked by the turn's input.
  if (!input.skip?.has("harness")) {
    // Ranked on the digest worker (`digest-worker.ts`), so a job's first request does not hold the loop.
    const digest = await harnessDigest({
      agentDir: input.agentDir, ...(input.harnessDir ? { localDir: input.harnessDir } : {}), ...(input.globalHarnessDir ? { globalDir: input.globalHarnessDir } : {}),
      flags: digestFlags(tools, skills), ...(input.query ? { query: input.query } : {}), ...(input.agent ? { agent: input.agent } : {}), ...(input.depth > 0 || input.rootJob ? { job: true } : {}),
      ...(input.comm ? { comm: true } : {}),
    });
    out.push({ key: "harness", text: digestPrefix(input.agent) + digest + HARNESS_DIGEST_SUFFIX, source: "Prime's formatHarnessStateForPrompt (vendor/prime-harness.ts) over <agentDir>/harness and the local store, with the agent's block in an agent's thread (prime-harness.ts formatDigest) (Prime: [harness-digest] message)" });
  }
  // The legacy chat's corrections block, which its context hook puts in once per context.
  const ledger = input.skip?.has("corrections") ? undefined : readLedger(input.ledgerFile ?? ledgerPath(input.ledgerDir ?? chatDataDir(input.agentDir)));
  const whole = ledger === undefined ? undefined : input.comm ? commLedgerPrompt(ledger) : input.depth === 0 && !input.rootJob ? ledger && ledgerPrompt(ledger, input.brief || input.cites ? briefCorrections([...input.brief ?? CHAT_BRIEF, ...input.cites ?? []]) : BRIEF_CORRECTIONS) : jobLedgerPrompt(ledger, input.task ?? "");
  // A job's block ends with the lines its task picked (`jobLedgerPrompt`), so the block differed between two jobs of one agent: in the 3 hours
  // from 16:40Z on 11-29, 92 of 195 job starts wrote the whole shared block again for them (~/work/p467-prompt-slop/job/REPORT.md). In a
  // context laid out shared first the block keeps the lines every job gets, and the picked ones follow in their own section, after the shared ones.
  // Whether the block is a job's is read off the block, so the root of a job that runs in its own thread is cut the same way once it reads one.
  const common = ledger !== undefined && input.ownLast && !input.comm ? jobLedgerPrompt(ledger) : undefined;
  const picked = common === undefined || !whole ? undefined : whole === common ? "" : whole.startsWith(`${common}\n`) ? whole.slice(common.length + 1) : undefined;
  const corrections = picked === undefined ? whole : common;
  if (corrections) out.push({ key: "corrections", text: corrections, source: "chat-corrections.ts ledgerPrompt or jobLedgerPrompt (Prime: [corrections] message)" });
  if (picked !== undefined) out.push({ key: TASK_CORRECTIONS_SECTION, text: picked && `${TASK_CORRECTIONS_LEAD}\n${picked}`, source: "chat-corrections.ts jobLedgerPrompt: the lines the job's task picked (Prime: inside the [corrections] message)" });
  if (writing && !input.skip?.has("writing")) out.push({ key: "writing", text: writingSection(writing), source: "the unslop skill's SKILL.md without its frontmatter (Prime: only its name and description in the skills list)" });
  return out;
}

export { WRITING_SKILL };

/**
 * The unslop skill's SKILL.md without its frontmatter, from the path the skills list names. Every thread gets it in full, because a skill
 * shows only its name and description until the model opens the file, and on 11-21 a measure of the last 7 days (`~/work/unslop-loaded/
 * measure_reads.py`) found it opened before the first post, report or commit in 0 of 187 comm roots, 1 of 226 work roots and 339 of 538
 * jobs. A comm thread cannot open a file at all. The owner asked in dm_agent-factory p58 (msg mwqtk65x): "skill:unslop 이거 로드되고 있지?"
 * A Prime chat reads the same file through the same chat-brief.ts functions, as the last guideline of its poteto_mode tool.
 */
function writingStandard(skills: readonly Skill[]): ContextFile | undefined {
  const skill = skills.find(entry => entry.name === WRITING_SKILL);
  const text = skill && skillBody(skill.filePath);
  return skill && text ? { path: skill.filePath, content: text } : undefined;
}

/** The `writing` section: a line that says the skill is loaded, then its text as the file holds it. */
export function writingSection(file: ContextFile): string {
  return `# Writing standard\n\n${writingGuideline(file.path, file.content)}`;
}

/** The ledger file of a folder. */
const ledgerPath = (dir: string): string => join(dir, "corrections.json");

function readLedger(file: string): Ledger | null {
  try {
    return parseLedger(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

/**
 * The ledger for the `corrections-new` section, which every request of every conversation reads: parsed again only when the file's size
 * or change time moved. corrections.json was 233 KB on 11-30.
 */
const ledgers = new Map<string, { stamp: string; ledger: Ledger | null }>();
function ledgerNow(file: string): Ledger | null {
  let stamp: string;
  try {
    const stat = statSync(file);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
  const kept = ledgers.get(file);
  if (kept?.stamp === stamp) return kept.ledger;
  const ledger = readLedger(file);
  ledgers.set(file, { stamp, ledger });
  return ledger;
}

/** The Prime parts joined as pi-ai joins sections: the string Prime's builder returns for the input, with the skills list of the thread's kind. */
export async function primeSystemPrompt(input: Omit<PrimePromptInput, "primeOnly">): Promise<string> {
  return (await primePromptParts({ ...input, primeOnly: true })).map(part => part.text).join("\n\n");
}

// ---------------------------------------------------------------------------------------------------------------------------
// The extension.

export interface PrimePromptOptions {
  agentDir: string;
  tools?: PromptTools;
  bundledSkillsDir?: string;
  ledgerDir?: string;
  /** The depth from which the thread's kernel refuses rlm.spawn; default `spawnDepthLimit()`. */
  maxDepth?: number;
  /** The thread the registry serves: its file for "Conversation log:", its name for a child's lines, its cwd when a conversation has none. */
  thread?: { id: string; file: string; name: () => string; cwd: string; harness?: () => Harness | undefined };
  log?: (line: string) => void;
  /** The clock that says whether a request is cold (`primePrompt` moves); default Date.now. */
  now?: () => number;
}

/**
 * The depth from which the kernel refuses rlm.spawn: RLM_MAX_DEPTH, else 2, read as `rlm.ts` DurableRlm reads it. A conversation at that
 * depth gets a prompt without the spawn guide. In the 14 days to 11-30, 1,857 of 3,203 jobs were jobs of jobs whose prompt said depth 1
 * and carried the guide, and 61 of them tried a spawn the kernel refused (~/work/p467-prompt-slop/job/REPORT.md).
 */
export function spawnDepthLimit(env: NodeJS.ProcessEnv = process.env): number {
  const limit = Number(env.RLM_MAX_DEPTH ?? "2");
  return Number.isInteger(limit) && limit >= 0 ? limit : 2;
}

/** The depth a base prompt states in Prime's "Recursive agent depth:" line; undefined for a conversation that shows no base prompt yet. */
function statedDepth(preamble: unknown): number | undefined {
  const stated = typeof preamble === "string" ? /^Recursive agent depth: (\d+)$/m.exec(preamble)?.[1] : undefined;
  return stated === undefined ? undefined : Number(stated);
}

/** The name a base prompt gives in Prime's "spawned by" line, in `preamble` or, in a context laid out shared sections first, in `thread`. */
function statedSpawner(shown: Partial<Record<string, unknown>>): string | undefined {
  for (const text of [shown.preamble, shown.thread]) {
    const stated = typeof text === "string" ? /^You are a child agent spawned by (.+)\. Task prompts are labeled /m.exec(text)?.[1] : undefined;
    if (stated !== undefined) return stated;
  }
  return undefined;
}

/**
 * Where a child conversation sits under its thread's root: how deep, counted over each conversation's owner as the kernel counts it
 * (`rlm.ts` depthOf), and the name of the job that spawned it, undefined for a job of the root, which the thread spawned.
 */
async function conversationPlace(harness: Harness, conversationId: ConversationId, context: Context): Promise<{ depth: number; spawnedBy?: string }> {
  const { depth, owner } = await harness.commit(async tx => {
    const owner = (await tx.conversation(conversationId))?.owner?.conversationId;
    let depth = 1;
    for (let at = owner; at !== undefined && at !== ROOT_CONVERSATION_ID && depth < 64; at = (await tx.conversation(at))?.owner?.conversationId) depth++;
    return { depth, owner };
  }, context);
  const spawnedBy = owner === undefined || owner === ROOT_CONVERSATION_ID ? undefined : (await harness.snapshot(RlmChildDoc, owner, context))?.name;
  return { depth, ...(spawnedBy ? { spawnedBy } : {}) };
}

/** Where one conversation of a thread sits: what `conversationPromptInput` reads to build its prompt. */
export interface PromptAt {
  conversationId: ConversationId;
  cwd: string;
  /** The thread's agent, from the `agent.ref` doc of its root conversation. */
  agent?: AgentRef;
  /** The root conversation's role text (`instructions` of its agent, `roleFields`), whose cited ids a work root's corrections block leaves out. */
  roleText?: string;
  /** The thread: its file for "Conversation log:", its name for a child's lines. */
  thread?: { id: string; file: string; name: string };
  /** The input a job's digest is ranked by. */
  query?: string;
  /** A job's task, which picks the brief-dependent lines of its corrections block. */
  task?: string;
  /** How deep a child conversation sits under the root (`conversationPlace`); default 1, a job of the root. */
  depth?: number;
  /** The job that spawned a child conversation, when the root did not (`conversationPlace`). */
  spawnedBy?: string;
  /** The sections the conversation already shows; a pinned one keeps that text and is not built. */
  shown?: Partial<Record<string, unknown>>;
  /** Build the harness digest of a root conversation too, which a thread sends as a message before each turn's input rather than as a section. */
  rootDigest?: boolean;
  /** The request moves a context that began with Prime's layout to the shared-first one (`primePrompt` moves), so its parts are cut as a new context's are. */
  moves?: boolean;
}

/**
 * The builder's input for one conversation: a root conversation is a chat (depth 0) and a child is a job at its depth under the root; a comm
 * thread's root gets the lean parts (`commRoot`) and `COMM_BRIEF`; a work thread's root gets `WORK_BRIEF`; the root of an agent's job thread (an `agent.ref` of role `job`) reads a
 * job's lines and corrections block; an agent's thread adds its brief and reads the agent's harness store. `primePrompt` builds
 * every request from it, and apps/chat's Prompt tab (`apps/chat/server/agent-prompt.ts`) shows an agent's prompts from it.
 */
export function conversationPromptInput(options: Pick<PrimePromptOptions, "agentDir" | "tools" | "bundledSkillsDir" | "ledgerDir" | "maxDepth">, at: PromptAt): PrimePromptInput {
  // A context that shows its base prompt keeps the depth that prompt states, so a job of a job that began as depth 1 keeps the bytes its cache holds.
  const depth = at.conversationId === ROOT_CONVERSATION_ID ? 0 : statedDepth(at.shown?.preamble) ?? at.depth ?? 1;
  const comm = depth === 0 && at.agent?.role === "comm";
  const rootJob = depth === 0 && at.agent?.role === "job";
  const work = depth === 0 && at.agent?.role === "work";
  // Like the depth, the name a context's base prompt already gives stays.
  const spawnedBy = depth === 0 ? undefined : statedSpawner(at.shown ?? {}) ?? at.spawnedBy;
  const brief = at.agent && briefFile(at.agent);
  const harnessDir = at.thread ? conversationHarnessDir(at.thread, at.conversationId, at.agent) : at.agent && agentHarnessDir(at.agent);
  const shown = at.shown ?? {};
  const ledgerFile = at.agent && ledgerRead(at.agent);
  const globalDir = getGlobalHarnessStateDir(options.agentDir);
  const globalHarnessDir = globalHarnessOf(at.agent, globalDir);
  return {
    agentDir: options.agentDir,
    cwd: at.cwd,
    ...(at.thread ? { messagesPath: at.thread.file, parentName: at.thread.name, session: harnessSessionOf(at.thread.id, at.conversationId) } : {}),
    ...(harnessDir ? { harnessDir } : {}),
    ...(globalHarnessDir !== globalDir ? { globalHarnessDir } : {}),
    ...(at.agent ? { agent: agentName(at.agent) } : {}),
    ...(at.agent?.test ? { test: true } : {}),
    ...(at.agent?.overlays?.length ? { overlays: at.agent.overlays } : {}),
    ...(ledgerFile ? { ledgerFile } : {}),
    ...(at.query ? { query: at.query } : {}),
    ...(at.task ? { task: at.task } : {}),
    ...(brief ? { agentBrief: brief } : {}),
    depth,
    // A context whose base prompt still names the thread keeps Prime's layout, so its sections stay the bytes the cache holds for it.
    ownLast: at.moves || !(typeof shown.preamble === "string" && shown[THREAD_SECTION] === undefined && (!at.thread || shown.preamble.includes(at.thread.file))),
    ...(comm ? { comm, brief: COMM_BRIEF } : {}),
    ...(work && at.agent ? { work, brief: WORK_BRIEF, cites: workCites(at.agent, at.roleText) } : {}),
    ...(rootJob ? { rootJob } : {}),
    // A context that shows Prime's progress paragraph keeps its base prompt whole until it moves, as it keeps its depth, so a warm cache holds.
    ...(typeof shown.preamble === "string" && shown.preamble.includes(PROGRESS_CUT.from) && !at.moves ? { keepBase: true } : {}),
    ...(typeof shown.preamble === "string" && !at.moves ? { shownBase: shown.preamble } : {}),
    ...(comm && typeof shown.preamble === "string" && typeof shown.context === "string" && !at.moves ? { shownContext: shown.context } : {}),
    ...(spawnedBy ? { spawnedBy } : {}),
    ...(depth >= (options.maxDepth ?? spawnDepthLimit()) ? { spawns: false } : {}),
    tools: options.tools ?? "prime",
    skip: new Set([...PINNED_SECTIONS].filter(key => (shown[key] !== undefined && !(comm && COMM_REBUILT.has(key)) && !(work && WORK_REBUILT.has(key))) || (key === "harness" && depth === 0 && !at.rootDigest))),
    ...(options.bundledSkillsDir ? { bundledSkillsDir: options.bundledSkillsDir } : {}),
    ...(options.ledgerDir ? { ledgerDir: options.ledgerDir } : {}),
  };
}

export function promptTools(env: NodeJS.ProcessEnv = process.env): PromptTools {
  return env[PROMPT_TOOLS_ENV] === "pi" ? "pi" : "prime";
}

/**
 * The pi-durable extension that renders Prime's prompt as sections. All sections of one request share one build. A pinned section keeps
 * the text the conversation already shows; every other section is rebuilt, and pi-durable sends only a changed section again, or for a
 * section in UPDATED_SECTIONS only its update section. The root conversation gets no `harness` section: its `beforeRequest` hook puts
 * each digest `deliverHarnessDigest` recorded before its input.
 */
export function primePrompt(options: PrimePromptOptions): Extension {
  const builds = new WeakMap<object, Promise<Map<PromptKey, string>>>();
  /**
   * Whether this request moves its context to the layout a context that starts now gets: an update section after each followed section
   * (`section-updates.ts`) and the thread's own lines after the shared sections (`ownLast`). A context from before either one keeps its
   * layout while its cache is warm, and gets a changed file as the whole section again: in the 1.2 hours after the install of 10:51Z on
   * 11-30, such contexts got 990,004 resent tokens per hour in jobs and 398,979 in work threads, against 410 tokens per change in a
   * context begun after it (~/work/p467-prompt-slop/live/measure.json).
   *
   * A cold request (`coldAt`) moves it. That request writes its whole prefix to the cache again, and `cache-shape.ts` folds every system
   * entry before it into the leading system message, so the sections in the new order add no write, and a later request finds the same
   * fold from the assistant timestamps. A warm context is never moved, since a changed leading message would write its history again.
   * pi-durable stores the move as the entries its order change gives (`planSections`): one that removes every section and one that
   * holds them all. The pinned sections keep their text, and the base prompt keeps the depth and the parent it states.
   * The measure of how long old contexts live and how often they turn cold is ~/work/p467-prompt-slop/old-contexts/REPORT.md.
   *
   * A context that already has this layout moves at a cold request too when it lags (`lags`). Until 12-06 it kept its update sections and
   * the base prompt lines cut after it began until its next compaction: Search product, misc.'s DM comm context carried about 10,500 tokens
   * a new comm context goes without, and in the 7 days to 12-05 the current-layout contexts of 61 agent roots sent 3,180,004 characters
   * of update sections in 407 cold requests (d10, ~/work/d10-261206/dm-comm-search-product-misc.md finding 1).
   */
  const lags = async (input: PromptInput, context: Context, preamble: string): Promise<boolean> =>
    [...UPDATED_SECTIONS].some(key => Boolean(input.shown[updateSection(key)]))
    // Every root of an agent's thread goes without Prime's progress paragraph (`baseCuts`); a job keeps it, so only a root is tested.
    || (preamble.includes(PROGRESS_CUT.from) && input.conversationId === ROOT_CONVERSATION_ID && await threadAgent(input.read, context) !== undefined);
  const moving = new WeakMap<object, Promise<boolean>>();
  const moves = (input: PromptInput, context: Context): Promise<boolean> => {
    let pending = moving.get(input);
    if (!pending) {
      const { shown: { preamble }, read } = input;
      pending = typeof preamble === "string" && keepsContext(read)
        ? (async () => {
          const old = !(input.shown[THREAD_SECTION] !== undefined && holdsUpdates(input.shown)) || await lags(input, context, preamble);
          return old && coldAt((await read.context(input.conversationId, context)).messages, (options.now ?? Date.now)());
        })()
        : Promise.resolve(false);
      moving.set(input, pending);
    }
    return pending;
  };
  /** What the followed sections of a request are compared with: nothing for a context that moves, as for one that starts. */
  const compared = async (input: PromptInput, context: Context): Promise<PromptInput["shown"]> => await moves(input, context) ? {} : input.shown;
  const parts = async (input: PromptInput, context: Context): Promise<Map<PromptKey, string>> => {
    const thread = options.thread;
    const agent = await threadAgent(input.read, context);
    // A job's digest is ranked by its task, the first input of its conversation, as Prime ranks a session's first digest by its first input,
    // and its corrections block takes the lines that task calls for, as Prime's does (`correction-delivery.ts` firstPrompt).
    // The root of an agent's job thread gets its digest as a message, so its task is read only for the corrections block.
    const pending = input.conversationId !== ROOT_CONVERSATION_ID ? input.shown.harness === undefined || input.shown.corrections === undefined
      : agent?.role === "job" && input.shown.corrections === undefined;
    const task = pending ? await firstInput(thread?.harness?.(), input.conversationId, context) : undefined;
    // Read once per context: a later request takes both from the base prompt the context shows (`conversationPromptInput`).
    const harness = input.conversationId !== ROOT_CONVERSATION_ID && typeof input.shown.preamble !== "string" ? thread?.harness?.() : undefined;
    const place = harness && await conversationPlace(harness, input.conversationId, context);
    const query = input.shown.harness === undefined ? task : undefined;
    const built = await primePromptParts(conversationPromptInput(options, {
      conversationId: input.conversationId,
      cwd: input.agent.cwd ?? (input.env as { cwd?: string } | undefined)?.cwd ?? thread?.cwd ?? process.cwd(),
      ...(thread ? { thread: { id: thread.id, file: thread.file, name: thread.name() } } : {}),
      ...(agent ? { agent } : {}),
      ...(input.agent.instructions ? { roleText: input.agent.instructions } : {}),
      ...(query ? { query } : {}),
      ...(task ? { task } : {}),
      ...place,
      shown: input.shown,
      ...(await moves(input, context) ? { moves: true } : {}),
    }));
    return new Map(built.map(part => [part.key, part.text]));
  };
  const build = (input: PromptInput, context: Context): Promise<Map<PromptKey, string>> => {
    let pending = builds.get(input);
    if (!pending) {
      pending = parts(input, context);
      pending.catch(error => options.log?.(`prime prompt failed: ${error instanceof Error ? error.message : String(error)}`));
      builds.set(input, pending);
    }
    return pending;
  };
  const followed = follower();
  const render = (key: PromptKey) => async (input: PromptInput, context: Context): Promise<string | undefined> => {
    if (key === "harness" && input.conversationId === ROOT_CONVERSATION_ID) return undefined;
    if (PINNED_SECTIONS.has(key) && input.shown[key] !== undefined && !(COMM_REBUILT.has(key) && await commRoot(input, context))
      && !(WORK_REBUILT.has(key) && await workRoot(input, context))) return input.shown[key];
    const current = (await build(input, context)).get(key);
    return UPDATED_SECTIONS.has(key) ? followed(key, await compared(input, context), current).section : current;
  };
  const renderUpdate = (key: PromptKey) => async (input: PromptInput, context: Context): Promise<string | undefined> =>
    followed(key, await compared(input, context), (await build(input, context)).get(key)).update;
  /**
   * The `corrections-new` section of a conversation whose corrections block is pinned. Three cases keep it out or empty.
   * 1. A comm thread's root rebuilds its short block at each request, so it needs none.
   * 2. A request that sends the block itself, the first of a context, sends the section empty: pi-ai leaves an empty section out of the
   *    prompt text, and the key then holds its place after `corrections`, so a later change is a patch of one section.
   * 3. A context whose baseline predates this section gets none until its next compaction or the request that moves it (`moves`):
   *    pi-durable re-sends every section when one appears in the middle of the order (`planSections`), which is the whole prompt
   *    again, 150 KB for a job on 11-30.
   * A job's lines are compared without its task: the brief-dependent lines sit in its block already and no ledger change adds one.
   */
  const firstLine = (text: string): string => text.split("\n", 1)[0]!;
  const newCorrections = async (input: PromptInput, context: Context): Promise<string | undefined> => {
    if (await commRoot(input, context)) return undefined;
    const held = input.shown.corrections;
    if (held === undefined) return (await build(input, context)).has("corrections") ? "" : undefined;
    const shown = input.shown[NEW_CORRECTIONS_SECTION] ?? (await moves(input, context) ? "" : undefined);
    if (shown === undefined) return undefined;
    const named = await threadAgent(input.read, context);
    const ledger = ledgerNow((named && ledgerRead(named)) ?? ledgerPath(options.ledgerDir ?? chatDataDir(options.agentDir)));
    if (!ledger) return shown;
    const root = input.conversationId === ROOT_CONVERSATION_ID;
    // The block hides the rules the context's own brief cites, so the ids are read off the guidance the context shows: a work thread
    // that began with the chat brief gets the work brief at its next request (`WORK_REBUILT`), and from the request after it a line for
    // each rule the chat brief held and the work brief does not.
    // A work root's block also hides the ids its agent's brief and role text cite (`workCites`), as its first build did.
    const agent = root ? named : undefined;
    const cites = agent?.role === "work" ? workCites(agent, input.agent.instructions) : [];
    const brief = typeof input.shown.guidance === "string" || cites.length ? briefCorrections([...typeof input.shown.guidance === "string" ? [input.shown.guidance] : CHAT_BRIEF, ...cites]) : BRIEF_CORRECTIONS;
    const chat = root ? ledgerPrompt(ledger, brief) ?? "" : "";
    // The root of an agent's job thread holds a job's block. One that began before it read as a job holds the chat's, and is compared with that.
    const asJob = !root || (firstLine(held) !== firstLine(chat) && agent?.role === "job");
    return newCorrectionsText(held, asJob ? jobLedgerPrompt(ledger) : chat);
  };
  /** A section of OWN_SECTIONS: the lines a job's task picked stay as the context first got them, like the block they come from, and the others follow the build. */
  const renderOwn = (key: (typeof OWN_SECTIONS)[number]) => async (input: PromptInput, context: Context): Promise<string | undefined> =>
    key === TASK_CORRECTIONS_SECTION && input.shown[key] !== undefined ? input.shown[key] : render(key)(input, context);
  return defineExtension({
    name: "prime-prompt",
    sections: [...PRIME_SECTIONS, ...EXTRA_SECTIONS].flatMap(key => [
      section(key, render(key), { tag: false }),
      ...(UPDATED_SECTIONS.has(key) ? [section(updateSection(key), renderUpdate(key), { tag: false })] : []),
      ...(key === "corrections" ? [section(NEW_CORRECTIONS_SECTION, newCorrections, { tag: false })] : []),
    ]).concat(OWN_SECTIONS.flatMap(key => [
      section(key, renderOwn(key), { tag: false }),
      ...(UPDATED_SECTIONS.has(key) ? [section(updateSection(key), renderUpdate(key), { tag: false })] : []),
    ])),
    hooks: [hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, context) => {
        const harness = options.thread?.harness?.();
        if (api.conversationId !== ROOT_CONVERSATION_ID || !harness) return undefined;
        const doc = await api.snapshot(HarnessDigestDoc, api.conversationId, context);
        if (!doc?.deliveries.length) return undefined;
        const view = keepsContext(api) ? await api.context(api.conversationId, context) : await (await harness.conversation(api.conversationId, context))?.context(context);
        const out = view && withDigests(messages, view, doc.deliveries);
        return out ? { messages: out } : undefined;
      },
    })],
  });
}

/**
 * The generation task's runtime, which pi-durable passes to a hook as its HookApi, also reads the conversation's context through the
 * range its scheduler keeps (`readContextFrom`): only the entries after the last read are read and parsed. `Conversation.context` reads
 * and parses every entry from the head marker on at each call. On 11-23 a request of comm thread 5d50e997, whose root holds 707 entries
 * and 19.7 MB with no compaction, read them all in the digest hook, about 130 ms of pi-host's loop per request on a copy rig
 * (~/work/pi-host-stalls/l-untracked/report.md).
 */
type KeepsContext = { context(conversationId: ConversationId, context: Context): Promise<ContextView> };
const keepsContext = <Api extends object>(api: Api): api is Api & KeepsContext => typeof (api as { context?: unknown }).context === "function";

/**
 * Whether the request is a comm thread's root conversation. A comm thread talks in its room and hands each task to its work thread, with no
 * tool that edits files (`agent-profile.ts`), so it goes without the parts that guide coding: the claude-rules of its cwd repo and each
 * CLAUDE.md beside an AGENTS.md. In place of the chat's corrections block it gets a short one of a job's rules and the rules on how its posts
 * read (`commLedgerPrompt`), rebuilt at each request rather than pinned, so a thread that showed the long one moves to it. On 11-21 those three parts were 72k, 44k and 28k of the 238k
 * characters of prompt and tools that comm thread 5d50e997 sent with each request.
 * It also goes without the parts that guide starting jobs, since its role hands every task to the work thread: Prime's "Delegating to
 * sub-agents" section and the base prompt's `rlm.spawn` lines (the builder's `allowRecursion`), the "Generic MCP Connections" section and
 * the poteto-mode line (`guidelines`). In the 14 days to 11-30 the 88 comm threads on us-metal02 ran 0 cells with `rlm.spawn` or an
 * `mcp` call and called poteto_mode 4 times (`python3 ~/work/p467-prompt-slop/comm-brief/measure.py`). The kernel still has `rlm` and
 * `mcp`; only the guide is gone. The base prompt's `rlm.create_session` paragraph is cut too (`baseCuts`), while its harness call contract
 * still names `rlm.spawn`.
 */
async function commRoot(input: PromptInput, context: Context): Promise<boolean> {
  return input.conversationId === ROOT_CONVERSATION_ID && (await threadAgent(input.read, context))?.role === "comm";
}
const CLAUDE_MD = /(^|\/)CLAUDE\.md$/i;
/**
 * The pinned sections a comm thread's root rebuilds at each request: its short corrections block, and its brief (`COMM_BRIEF`), so a
 * thread that showed the chat's brief or an older comm brief moves to the one this release holds, as one changed section.
 */
const COMM_REBUILT: ReadonlySet<PromptKey> = new Set(["corrections", "guidance"]);
/**
 * The pinned section a work thread's root rebuilds at each request: its brief (`WORK_BRIEF`), so a context that began with the chat's
 * brief or an older work brief moves to the one this release holds, as one changed section at its tail. Until 12-06 such a context kept
 * the chat's brief until its next compaction. That brief tells the thread to reach the owner only through tell_owner, which a work thread
 * lacks, and the copy of 11-28 opens its release bullet with c74's pre-approval of every prod promote, which c269 replaced. On 12-06 the
 * work threads of 5 of the 17 agents still read it, product analytics bot's since its compaction of 11-28 (d10,
 * ~/work/d10-261206/work-product-analytics-bot.md).
 */
const WORK_REBUILT: ReadonlySet<PromptKey> = new Set(["guidance"]);
async function workRoot(input: PromptInput, context: Context): Promise<boolean> {
  return input.conversationId === ROOT_CONVERSATION_ID && (await threadAgent(input.read, context))?.role === "work";
}

/** The text of a conversation's first input, a job's task, or undefined when it has none yet. */
async function firstInput(harness: Harness | undefined, conversationId: ConversationId, context: Context): Promise<string | undefined> {
  const view = harness && await (await harness.conversation(conversationId, context))?.context(context);
  if (!view) return undefined;
  for (const [index, entry] of view.entries.entries()) {
    const message = view.contributions[index]?.[0];
    if (message?.role !== "user" || entry.kind === "pi.compaction" || entry.kind === "pi.reset") continue;
    const text = queryText(entry, message);
    if (text.trim()) return text;
  }
  return undefined;
}

/**
 * Prime's harness check at a turn it starts, for an input about to be submitted to a thread's root conversation: records the digest or the
 * update the turn gets, if any, in the conversation's `prime.harness-digests` document. A steer into a running turn gets none, as Prime
 * checks only when a turn starts. Calls for one thread must not overlap.
 */
export async function deliverHarnessDigest(options: PrimePromptOptions & { thread: NonNullable<PrimePromptOptions["thread"]> }, harness: Harness,
  conversationId: ConversationId, input: { text: string; whenBusy?: "steer" | "followUp" | "reject" }, context: Context, now = Date.now()): Promise<void> {
  if (conversationId !== ROOT_CONVERSATION_ID) return;
  if (input.whenBusy === "steer" && (await harness.snapshot(LiveDoc, conversationId, context))?.run) return;
  const conversation = await harness.conversation(conversationId, context);
  if (!conversation) return;
  const summary = await contextSummary(harness, conversationId, context);
  if (!summary) return;
  const cwd = (await conversation.agent(context)).cwd ?? options.thread.cwd;
  const tools = TOOLS[options.tools ?? "prime"].root;
  const { skills } = await primeResources(options.agentDir, cwd, options.bundledSkillsDir ?? bundledSkillsDir());
  const agent = await threadAgent(harness, context);
  const goal = await goalObjective(harness, conversationId);
  // The ranking runs on the digest worker (`digest-worker.ts`), against the deliveries the doc holds now; calls for one thread do not
  // overlap, so the commit below reads the same ones.
  const held = (await harness.snapshot(HarnessDigestDoc, conversationId, context))?.deliveries ?? [];
  const next = await harnessDelivery({
    agentDir: options.agentDir, localDir: conversationHarnessDir(options.thread, conversationId, agent), flags: digestFlags(tools, skills),
    ...(agent?.harnessGlobal ? { globalDir: globalHarnessOf(agent, getGlobalHarnessStateDir(options.agentDir)) } : {}),
    input: [input.text], recent: [...summary.recent], goal, delivered: keptDeliveries(summary.head?.id, held),
    after: summary.tail, now, ...(agent ? { agent: agentName(agent) } : {}), ...(agent?.role === "job" ? { job: true } : {}),
    ...(agent?.role === "comm" ? { comm: true, cold: summary.lastAssistantAt !== undefined && now - summary.lastAssistantAt >= COLD_MS } : {}),
  }, options.log);
  await conversation.commit(async tx => {
    const doc = await tx.doc(HarnessDigestDoc, conversationId);
    const kept = keptDeliveries(summary.head?.id, doc.deliveries);
    if (next || kept.length !== doc.deliveries.length) doc.deliveries = [...kept, ...(next ? [next] : [])];
  }, context);
}
