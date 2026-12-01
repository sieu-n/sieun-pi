/**
 * The global rules file (sieun-pi `config/AGENTS.md`, which Prime's loader reads as `<agentDir>/AGENTS.md`) as one kind of thread reads it.
 * The rules that kind acts on keep their number and text, and one line names the rules left out and the file that holds them. The text of
 * a rule that kind does not read never reaches its prompt, so an edit of that rule changes none of its sections and sends no update.
 *
 * A comm thread hands every task to its work thread and runs only look-ups, so it reads rules 1, 5, 8, 12 and 13. In the 14 days to
 * 12-01 the 91 comm threads made 0 `rlm.spawn` or `rlm.create_session` calls and sent all 727 of their agent messages to a sibling.
 * Their 1,726 cells ran no kill, `systemd-run`, test suite, crawl or monitoring stack. The count per rule, and for each rule left out the
 * sentence of the comm prompt that holds what it needs, is in ~/work/p467-prompt-slop/rows/comm-global-rules/REPORT.md. A test reads the
 * real file and fails when a number here names another rule.
 */

/** The kinds of thread that read a cut of the global rules. */
export type RulesKind = "comm";

/** The rules each kind leaves out, by their number in the file. */
export const LEFT_OUT_RULES: Readonly<Record<RulesKind, readonly number[]>> = { comm: [2, 3, 4, 6, 7, 9, 10, 11] };

/** Why a kind leaves its rules out, as the line that names them says it. */
const WHY: Readonly<Record<RulesKind, string>> = { comm: "work your work thread does" };

const RULE_START = /^(\d+)\. /;

/**
 * `text` without the numbered rules in `leftOut`, each kept rule under its number in the file, with one line under the heading that
 * names the rules left out and `path`. A rule runs from its numbered line to the next one, so its bullets and indented paragraphs go
 * with it. The text comes back unchanged when it holds none of `leftOut`.
 */
export function rulesFor(text: string, path: string, kind: RulesKind, leftOut: readonly number[] = LEFT_OUT_RULES[kind]): string {
  const lines = text.split("\n");
  const present = lines.map(line => Number(RULE_START.exec(line)?.[1] ?? NaN)).filter(rule => leftOut.includes(rule));
  if (present.length === 0) return text;
  const one = present.length === 1;
  const names = one ? `Rule ${present[0]} is` : `Rules ${present.slice(0, -1).join(", ")} and ${present.at(-1)} are`;
  const note = `${names} left out here, because ${one ? "it covers" : "they cover"} ${WHY[kind]}. Read ${one ? "it" : "them"} in ${path}.`;
  const out: string[] = [];
  let rule: number | undefined;
  for (const line of lines) {
    const start = RULE_START.exec(line);
    if (start && rule === undefined) out.push(note, "");
    if (start) rule = Number(start[1]);
    if (rule === undefined || !leftOut.includes(rule)) out.push(line);
  }
  return out.join("\n");
}
