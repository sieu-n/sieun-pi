/**
 * Which skills the `skills` section of a prompt lists for each kind of thread, and the path it gives a skill from Prime's install folder.
 *
 * Until 11-30 every thread of all 18 agents listed the same 26 entries, about 5,400 tokens. The owner asked in #sw-factory-build p268
 * (mx2771n7): "is there any slop? i notice skills under .local/prime-agent, or things like setup-pstack". The counts below are
 * conversations of the 14 days to 11-30 that opened a skill's files or called its import (~/work/p467-prompt-slop/fleet/REPORT.md,
 * "Skills: listed today, opened and used in 14 days"; the checks of each cut are in ~/work/p467-prompt-slop/skills-per-kind/REPORT.md).
 *
 * The lists change only what the section names. The kernel imports every Python skill Prime's loader finds for the cwd whatever a list
 * says (`rlm.ts` pythonSkills), and Prime's base prompt, which `prime-prompt.ts` builds from the whole loaded list, still names each
 * import in its "Installed Python skill modules (pre-imported)" line. A thread reads the API of an import that has no entry with
 * `help(<module>)`, as that line says.
 */
import { mkdirSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/** `comm`: the root of a room or DM thread. `work`: a work thread's root, a job, and the root of a duty or check-in job. */
export type ListKind = "comm" | "work";

/**
 * The skills a comm thread's root lists. It talks in its room and hands each task to its work thread: of 86 room and DM conversations, 9
 * opened any skill file, 69 used `agent_message`, 14 `agent_observe`, 14 `board`, 19 `wiki` and 9 `attach_image`. `sw-factory` and
 * `refine-harness` say how its posts read and where his correction goes. `virev-design` is the owner's rule c259: a comm thread answers
 * "is this good?" about a screen itself. The unslop entry is left out because the `writing` section holds that skill's whole text.
 */
export const COMM_LISTED: ReadonlySet<string> = new Set(["board", "wiki", "sw-factory", "refine-harness", "virev-design", "attach-image", "agent-observe", "agent-message"]);

/**
 * The loaded skills a work thread, a job and a duty job do not list. Of 18 work, 3,234 job and 1,762 duty job conversations, the files of
 * each were opened in 0, 10 and 1 (`setup-pstack`, whose reference other skills name by its path), 0, 3 and 0 (`resume-paused-sessions`,
 * which restarts Prime runs), 0, 7 and 0 (`skill-creator`), 0, 2 and 0 (`goal`), 0, 1 and 0 (`mcp`), 0, 3 and 0 (`rlm-heartbeat`) and
 * 0, 1 and 0 (`compact`). The imports `goal`, `compact`, `mcp` and `rlm_heartbeat` were used in 10, 12, 12 and 2 of them. A skill
 * loaded later is listed until it is named here, so a new one is never missing by default.
 */
export const WORK_UNLISTED: ReadonlySet<string> = new Set(["setup-pstack", "resume-paused-sessions", "skill-creator", "goal", "mcp", "rlm-heartbeat", "compact"]);

/** The skills of `skills` that a thread of `kind` lists, in the order they were loaded. */
export function listedSkills<T extends { name: string }>(skills: readonly T[], kind: ListKind): T[] {
  return skills.filter(skill => (kind === "comm" ? COMM_LISTED.has(skill.name) : !WORK_UNLISTED.has(skill.name)));
}

/** The link's name under `<agentDir>/pi-host`. */
export const PRIME_SKILLS_LINK = "prime-skills";

/**
 * `<agentDir>/pi-host/prime-skills`, a link to `bundled`, the skills folder of the Prime release the daemon runs, pointed there again
 * when a Prime update moved that folder; `bundled` itself when the link cannot be written. The folder's own path holds the release's
 * name, 150 characters on 11-30, and each new release changed the `<location>` line of all ten install-folder entries in every prompt:
 * 150 whole-list resends, 698,395 tokens, in the 14 days to 11-30 (~/work/p467-prompt-slop/fleet/resends.json, "location or type
 * changed"). The link is replaced by a rename, so a reader never finds it missing, and two pi-host processes that write it at once
 * leave one whole link.
 */
export function primeSkillsLink(agentDir: string, bundled: string): string {
  const link = join(agentDir, "pi-host", PRIME_SKILLS_LINK);
  try {
    if (readlinkSync(link) === bundled) return link;
  } catch {
    // No link yet.
  }
  const next = `${link}.${process.pid}`;
  try {
    mkdirSync(dirname(link), { recursive: true });
    rmSync(next, { force: true });
    symlinkSync(bundled, next);
    renameSync(next, link);
    return link;
  } catch {
    try {
      rmSync(next, { force: true });
    } catch {
      // Nothing was written.
    }
    return bundled;
  }
}

/** `skills` with each one under `bundled` named by its path through `primeSkillsLink`; the kernel and Prime's loader keep the real path. */
export function atStablePaths<T extends { filePath: string }>(skills: readonly T[], agentDir: string, bundled: string): T[] {
  const root = resolve(bundled) + sep;
  if (!skills.some(skill => skill.filePath.startsWith(root))) return [...skills];
  const link = primeSkillsLink(agentDir, resolve(bundled));
  return skills.map(skill => (skill.filePath.startsWith(root) ? { ...skill, filePath: join(link, skill.filePath.slice(root.length)) } : skill));
}

/**
 * The text of the `skills` section for a thread of `kind`: `format`, Prime's own `formatSkillsForPrompt`, over the skills the kind
 * lists, without the blank lines the formatter opens with; an empty string when the kind lists none of the loaded skills.
 */
export function skillsListText<T extends { name: string; filePath: string }>(format: (skills: T[]) => string, skills: readonly T[], at: { kind: ListKind; agentDir: string; bundled: string }): string {
  return format(atStablePaths(listedSkills(skills, at.kind), at.agentDir, at.bundled)).replace(/^\n\n/, "");
}
