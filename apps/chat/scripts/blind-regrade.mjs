#!/usr/bin/env node
/**
 * Grades stored blind replies again with today's checks, read-only: no test agent, no room, no blind run.
 *
 *   node apps/chat/scripts/blind-regrade.mjs [--read] [--server http://127.0.0.1:5184] <run.jsonl> ...
 *   node apps/chat/scripts/blind-regrade.mjs --gold <pairs.json> [--times 3] [--model <id>] [--server ...]
 *
 * The first form takes --out files of blind-replies.mjs, such as `~/work/owner-style/runs/<stamp>/<set>.jsonl`, and prints one JSON line
 * per answered ask: the pass stored at the time, the pass by today's `checks` and the checks that fail now. With `--read` each failed
 * word-list check goes to the reader (`confirmFails`) and a several-questions ask to `gradeQuestions`, as in a live run; without it no
 * model is called. Run it over the stored replies before a check or a cap changes: from 11-20 to 11-29 a check failed a right reply in
 * 17 of 49 stored failed asks, 8 of them by a count in the wrong unit (list markers counted as words, 35 words a line for his 35 words a
 * sentence), and d4 read red for it on 5 days (~/work/agent-duties/returns-261129/owner-style.md). The timing check is left out for a
 * line stored before blind-replies.mjs wrote `firstPost`. A --out line of blind-follow-up.mjs is graded by blind-follow-up-checks.mjs, and its
 * JSON line names each check that `flipped` from its stored value.
 *
 * The second form reads labelled pairs of one reply and one failed word-list check (test/server/style-gold-261129.json) `--times` times
 * each and prints how often the reader passed a right reply and kept a real miss, so a change to `READ_RULES`, `READER_SYSTEM` or
 * `READER_MODEL` is measured before it ships. A pair labelled "unsure" is read and reported but counts for neither.
 *
 * Exit 0 when it ran; the numbers are the result.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { checks } from "./blind-checks.mjs";
import { grade } from "./blind-follow-up-checks.mjs";
import { confirmFails, gradeQuestions, modelReader, READER_MODEL, READER_SYSTEM, readerPrompt, readVerdict } from "./natural-checks.mjs";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { read: { type: "boolean" }, gold: { type: "string" }, times: { type: "string" }, model: { type: "string" }, server: { type: "string" } } });
const server = values.server ?? "http://127.0.0.1:5184";

const judge = modelReader(server);
const silent = async () => { throw new Error("no --read, so no model was asked"); };

/** One stored blind-follow-up.mjs line graded again; a line of a run that threw holds no checks and is skipped. */
function regradeFollowUp(line) {
  const now = grade(line);
  return {
    followUp: line.at, stored: !!line.pass, now: now.every(([, ok]) => ok !== false),
    failed: now.filter(([, ok]) => ok === false).map(([name]) => name),
    flipped: now.filter(([name, ok]) => (line.checks[name] ?? line.checks[name.replace(/ or its whole answer within \d+ s$/, "")]) !== ok).map(([name, ok]) => `${name}: ${ok}`),
  };
}

/** One stored ask line graded again; null for a summary line or an ask that got no reply. */
async function regrade(line, read) {
  if (line.followUp?.eyes && line.checks) return regradeFollowUp(line);
  if (line.ask === undefined || !line.expect || !line.replies?.length) return null;
  const posts = line.replies.map((text, index) => ({ id: `p${index}`, text }));
  const versions = new Map(posts.map((post, index) => [post.id, line.versions?.[index] ?? [post.text]]));
  const questions = line.expect === "questions" ? await gradeQuestions(posts.at(-1).text, read ?? silent, line.ask) : undefined;
  const byCode = checks({ expect: line.expect }, posts, line.askIds?.length || 1, versions, { sign: line.first, post: line.firstPost }, questions?.checks)
    .filter(([name]) => line.firstPost !== undefined || !name.startsWith("a first post within"));
  const confirmed = read ? await confirmFails(byCode, { ask: line.ask, posts: [...versions.values()] }, read) : { checks: byCode, read: [] };
  return {
    ask: line.ask.slice(0, 80), expect: line.expect, stored: !!line.pass, now: confirmed.checks.every(([, ok]) => ok),
    failed: [...new Set(confirmed.checks.filter(([, ok]) => !ok).map(([name]) => name))],
    ...(confirmed.read.length ? { read: confirmed.read } : {}), ...(questions && questions.graded.by !== "words" ? { graded: questions.graded } : {}),
  };
}

if (values.gold) {
  const pairs = JSON.parse(readFileSync(values.gold, "utf8")).pairs;
  const times = Number(values.times ?? 3);
  const model = values.model ?? READER_MODEL;
  const count = { right: { follows: 0, breaks: 0, none: 0 }, miss: { follows: 0, breaks: 0, none: 0 }, unsure: { follows: 0, breaks: 0, none: 0 } };
  const readPair = async pair => {
    const verdicts = await Promise.all(Array.from({ length: times }, () => judge({ system: READER_SYSTEM, prompt: readerPrompt(pair.check, pair.ask, pair.versions), model }).then(readVerdict, () => null)));
    for (const verdict of verdicts) count[pair.truth][verdict ?? "none"]++;
    const wrong = pair.truth === "right" ? verdicts.some(v => v !== "follows") : pair.truth === "miss" ? verdicts.some(v => v === "follows") : false;
    if (wrong) console.log(JSON.stringify({ file: pair.file, check: pair.check, truth: pair.truth, verdicts }));
  };
  // Two pairs at a time, so at most 6 calls run at once with the default --times, as in the 11-29 measure.
  for (let at = 0; at < pairs.length; at += 2) await Promise.all(pairs.slice(at, at + 2).map(readPair));
  console.log(JSON.stringify({ model, pairs: pairs.length, times, ...count }));
} else {
  const total = { asks: 0, followUps: 0, stored: 0, now: 0, changed: 0 };
  for (const file of positionals) {
    for (const text of readFileSync(file, "utf8").split("\n").filter(row => row.trim())) {
      const result = await regrade(JSON.parse(text), values.read ? judge : undefined);
      if (!result) continue;
      total[result.followUp ? "followUps" : "asks"]++;
      total.stored += Number(result.stored);
      total.now += Number(result.now);
      total.changed += Number(result.stored !== result.now);
      console.log(JSON.stringify({ file, ...result }));
    }
  }
  console.log(JSON.stringify(total));
}
