/**
 * What a running conversation gets when a file behind one of its prompt sections changes: only the changed parts, in a short update section
 * right after that section, which stays as the context first got it. `prime-prompt.ts` renders both.
 *
 * pi-durable sends a changed section again in full as a `pi.system` entry at the conversation's tail (`planSections`), and every later
 * request of that context carries the copy. In the 3 hours to 19:50Z on 11-29, the conversations of 41 threads of the 18 agents got 776
 * such copies of `skills`, `context`, `rules`, `repo-skills` and `writing`, 5.4M tokens and $58 of cache writes: one edited skill
 * description sent each running conversation the whole 14.5k character list, and one new rule in config/AGENTS.md sent the whole 24k
 * character Project Context. Replayed on the same entries, the updates here are 0.67M tokens
 * (~/work/p467-prompt-slop/resends/replay.mts and replay.json; 14 days in ~/work/p467-prompt-slop/fleet/resends.json).
 *
 * Each update is whole against the section the context holds, so a second change before the next compaction sends the first one again
 * beside it, and a new context starts with the current files and an empty update.
 */

/** The key of the update section that follows section `key`. */
export const updateSection = (key: string): string => `${key}-new`;

/**
 * Whether the request writes the context's first system entry, after a start or a compaction. A compaction keeps the newest entries
 * before it, so `shown` can hold a section a kept update entry sent. `preamble` is the section to ask for, since an update entry holds
 * it only after a cwd move or a Prime release, and a context read as running in that case still gets every text, in an update.
 */
export const freshContext = (shown: Readonly<Partial<Record<string, unknown>>>): boolean => shown.preamble === undefined;

// ---------------------------------------------------------------------------------------------------------------------------
// A skills list: Prime's `<available_skills>` entries.

const SKILL = /^[ \t]*<skill>\n[\s\S]*?<\/skill>$/gm;
const skillEntries = (text: string): Map<string, string> =>
  new Map((text.match(SKILL) ?? []).map(entry => [/<name>([\s\S]*?)<\/name>/.exec(entry)?.[1] ?? entry, entry]));

/**
 * The entries of `current` that `held` lacks or holds with another description, type or location, and the names only `held` lists; an
 * empty string when the two list the same entries. An entry whose description alone changed is sent too: the description is all a
 * thread reads of a skill before it opens the file, and one entry is about 500 characters.
 */
export function skillsUpdate(tag: string, name: string, held: string, current: string): string {
  const had = skillEntries(held);
  const have = skillEntries(current);
  const changed = [...have].filter(([skill, entry]) => had.get(skill) !== entry).map(([, entry]) => entry);
  const gone = [...had.keys()].filter(skill => !have.has(skill));
  if (changed.length === 0 && gone.length === 0) return "";
  return [
    `[${tag} update] The ${name} of your prompt changed after it was sent. An entry below replaces the entry of the same name, or is new.`,
    ...(changed.length ? ["", "<available_skills>", ...changed, "</available_skills>"] : []),
    ...(gone.length ? ["", `No longer listed: ${gone.join(", ")}.`] : []),
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------------
// A markdown text: items, each under the file and headings before it.

export interface TextShape {
  /** What the update calls the section. */
  name: string;
  /** A line that starts one file's part of the section; its first group is the file's path. */
  file?: RegExp;
}

/**
 * The unit an update sends: a heading, a list item, a table row or a paragraph with the lines it wraps onto, or a whole fenced block.
 * A run of lines between blank lines is too coarse: rules 1 to 8 of config/AGENTS.md are 8 list items with no blank line between them,
 * 16k characters. A single line is too fine: the rules under auto-sns-agent's .claude/rules wrap each sentence over several lines.
 */
interface Item { text: string; where: string; gap: boolean }

const STARTS_ITEM = /^\s*(?:#{1,6} |[-*+] |\d+[.)] |\||```|~~~)/;

/** The items of `text`, each with where it stands (its file and the headings it is under) and whether a blank line comes before it. */
function items(text: string, shape: TextShape): Item[] {
  const out: Item[] = [];
  let file: string | undefined;
  let headings: { level: number; title: string }[] = [];
  let fenced = false;
  let gap = false;
  let open: { lines: string[]; where: string; gap: boolean } | undefined;
  const close = (): void => {
    if (open) out.push({ text: open.lines.join("\n"), where: open.where, gap: open.gap });
    open = undefined;
  };
  const where = (): string => {
    const titles = headings.map(heading => heading.title).join(" > ");
    if (file) return titles ? `In ${file}, under "${titles}"` : `In ${file}`;
    return titles ? `Under "${titles}"` : "At the top";
  };
  for (const line of text.split("\n")) {
    if (fenced) {
      open!.lines.push(line);
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = false;
        close();
      }
      continue;
    }
    if (!line.trim()) {
      close();
      gap = true;
      continue;
    }
    const path = shape.file?.exec(line)?.[1];
    if (path) {
      file = path;
      headings = [];
    }
    if (path || STARTS_ITEM.test(line)) close();
    open ??= { lines: [], where: where(), gap };
    gap = false;
    open.lines.push(line);
    fenced = /^\s*(```|~~~)/.test(line);
    const heading = path ? null : /^(#{1,6}) +(.*\S)/.exec(line);
    if (heading) headings = [...headings.filter(held => held.level < heading[1]!.length), { level: heading[1]!.length, title: heading[2]! }];
    if (path || heading) close();
  }
  close();
  return out;
}

interface Hunk { from: number; removed: number; at: number; added: number }

/** The runs where `b` differs from `a`, by their longest common subsequence: `a[from, from + removed)` became `b[at, at + added)`. */
function hunks(a: readonly string[], b: readonly string[]): Hunk[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.length - head - tail;
  const y = b.length - head - tail;
  const width = y + 1;
  const common = new Uint32Array((x + 1) * width);
  for (let i = x - 1; i >= 0; i--) {
    for (let j = y - 1; j >= 0; j--) {
      common[i * width + j] = a[head + i] === b[head + j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const out: Hunk[] = [];
  let open: Hunk | undefined;
  for (let i = 0, j = 0; i < x || j < y;) {
    if (i < x && j < y && a[head + i] === b[head + j]) {
      open = undefined;
      i++;
      j++;
      continue;
    }
    if (!open) out.push(open = { from: head + i, removed: 0, at: head + j, added: 0 });
    if (j < y && (i === x || common[i * width + j + 1]! >= common[(i + 1) * width + j]!)) {
      open.added++;
      j++;
    } else {
      open.removed++;
      i++;
    }
  }
  return out;
}

/** How an update names an item the context holds: the first 80 characters of its first line, enough to find it in the section. */
const START_CHARS = 80;
const start = (item: Item): string => `"${item.text.split("\n", 1)[0]!.trim().slice(0, START_CHARS)}"`;
const began = (gone: readonly Item[]): string =>
  gone.length === 1 ? `the lines that began ${start(gone[0]!)}` : `the lines from the one that began ${start(gone[0]!)} through the one that began ${start(gone.at(-1)!)}`;

/**
 * The items of `current` that `held` lacks, each run under a line that says where it stands and which lines it replaces, and a line for
 * each run that only went; an empty string when the two hold the same items in the same order. Undefined when a whole file left the
 * section, such as the CLAUDE.md a thread drops when it becomes a comm thread: a line that says so would leave the file's text in the
 * prompt, so the caller sends the section again without it.
 */
export function textUpdate(tag: string, shape: TextShape, held: string, current: string): string | undefined {
  const a = items(held, shape);
  const b = items(current, shape);
  const runs = hunks(a.map(item => item.text), b.map(item => item.text));
  if (runs.length === 0) return "";
  if (shape.file && runs.some(run => a.slice(run.from, run.from + run.removed).some(item => shape.file!.test(item.text)))) return undefined;
  const parts = runs.map(run => {
    const gone = a.slice(run.from, run.from + run.removed);
    const added = b.slice(run.at, run.at + run.added);
    if (added.length === 0) return `${gone[0]!.where}, removed: ${began(gone)}.`;
    const body = added.map((item, index) => `${index === 0 ? "" : item.gap ? "\n\n" : "\n"}${item.text}`).join("");
    return `${added[0]!.where}, ${gone.length ? `in place of ${began(gone)}` : "new"}:\n\n${body}`;
  });
  return [`[${tag} update] Parts of the ${shape.name} of your prompt changed after it was sent. Each part below says where it stands and what it replaces, and it holds from now on.`, ...parts].join("\n\n");
}

// ---------------------------------------------------------------------------------------------------------------------------
// The sections that follow their files.

type Update = { name: string; changed(held: string, current: string): string | undefined };
const skills = (tag: string, name: string): Update => ({ name, changed: (held, current) => skillsUpdate(tag, name, held, current) });
const text = (tag: string, shape: TextShape): Update => ({ name: shape.name, changed: (held, current) => textUpdate(tag, shape, held, current) });

/**
 * The sections whose changes go out as an update, with what each update calls its section. `preamble`, `delegation` and `mcp` are left
 * out: they change with a Prime release or the MCP settings, and in 14 days their copies were 0.6M of the 66M resent tokens.
 */
const UPDATES: Readonly<Record<string, Update>> = {
  context: text("context", { name: "Project Context", file: /^## (\/.+)$/ }),
  skills: skills("skills", "skills list"),
  "repo-skills": skills("repo-skills", "repo skills list"),
  rules: text("rules", { name: "project rules", file: /^Contents of (\S+) \(/ }),
  writing: text("writing", { name: "writing standard" }),
  // The agent's brief.md, which a context laid out shared first holds apart from Project Context (`cache-shape.ts` BRIEF_SECTION).
  "agent-brief": text("agent-brief", { name: "agent brief", file: /^## (\/.+)$/ }),
};
export const UPDATED_SECTIONS: ReadonlySet<string> = new Set(Object.keys(UPDATES));

/**
 * Whether a running context holds the update key of every followed section, as each context does that began with this code. One that
 * lacks a key began before that section had an update and gets the section whole at each change (`followed`, case 2).
 */
export const holdsUpdates = (shown: Readonly<Partial<Record<string, unknown>>>): boolean =>
  [...UPDATED_SECTIONS].every(key => shown[updateSection(key)] !== undefined);

/** What a request renders for a followed section and for the update section after it; `undefined` leaves a section out. */
export interface Followed { section: string | undefined; update: string | undefined }

type Difference = (key: string, held: string, current: string) => string | undefined;
const difference: Difference = (key, held, current) => UPDATES[key]!.changed(held, current);

/**
 * Section `key` and its update for a request whose context shows `shown`, when the files now give `current`.
 *
 * 1. A context's first request sends `current` and an empty update. pi-ai leaves an empty section out of the prompt text, and its key
 *    then holds its place in the order, so a later change is a patch of that one section.
 * 2. A context whose first entry predates the update sections follows its files as before, the whole section again at each change,
 *    until its next compaction or its next cold request, which moves it (`prime-prompt.ts` moves): a section that first appears in the middle of the order makes pi-durable send every section again
 *    (`planSections`), which in the 3 hours to 19:50Z on 11-29 sent 40 conversations their whole prompt 43 times, 3.3M tokens, when
 *    `repo-skills` first appeared.
 * 3. Otherwise the section stays as the context holds it and the update carries the difference. A section the context began without
 *    arrives whole in the update, for the same reason as 2, and one whose source went is removed, which changes no order.
 * 4. When a whole file left the section, or the update would be as long as the section, the section goes again and the update is empty.
 */
export function followed(key: string, shown: Readonly<Partial<Record<string, string>>>, current: string | undefined, differ: Difference = difference): Followed {
  if (freshContext(shown)) return { section: current, update: "" };
  const before = shown[updateSection(key)];
  if (before === undefined) return { section: current, update: undefined };
  const held = shown[key];
  if (current === undefined) return { section: undefined, update: before && held === undefined ? `[${key} update] The part of your prompt that the update before this one added no longer applies.` : "" };
  const name = UPDATES[key]!.name;
  if (held === undefined) return { section: undefined, update: `[${key} update] This part, the ${name}, was added to your prompt after it was sent.\n\n${current}` };
  const update = held === current ? "" : differ(key, held, current);
  if (update === undefined || update.length >= current.length) return { section: current, update: "" };
  // An update that was sent and no longer holds, such as a description put back, is taken back in words, since an empty section says nothing.
  return { section: held, update: update || (before ? `[${key} update] The ${name} of your prompt holds again as first sent, and the update before this one no longer applies.` : "") };
}

/**
 * `followed` for one thread's requests, which keeps the difference of each section's newest pair of texts. Each request renders a
 * section and its update, and a context that holds an older text does so until its next compaction, while a diff of the 76k character
 * `rules` of auto-sns-agent took 6 to 58 ms on 11-30 (~/work/p467-prompt-slop/resends/replay-samples). So the diff runs once per held
 * text, and a new `current` drops the section's older ones. The conversations of one thread share their files, so one `current` per
 * section serves them all.
 */
export function follower(): (key: string, shown: Readonly<Partial<Record<string, string>>>, current: string | undefined) => Followed {
  const kept = new Map<string, { current: string; byHeld: Map<string, string | undefined> }>();
  const once: Difference = (key, held, current) => {
    let pair = kept.get(key);
    if (pair?.current !== current) kept.set(key, pair = { current, byHeld: new Map() });
    if (!pair.byHeld.has(held)) pair.byHeld.set(held, difference(key, held, current));
    return pair.byHeld.get(held);
  };
  return (key, shown, current) => followed(key, shown, current, once);
}
