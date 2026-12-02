/**
 * The checks of one blind ask's answer, kept apart from blind-replies.mjs so stored replies can be graded again with no test agent:
 * blind-replies.mjs creates an agent the moment it loads, so nothing could import its checks, and each check change was tried on stored
 * replies by hand or not at all. blind-regrade.mjs reads `~/work/owner-style/runs/**.jsonl` through `checks` and `confirmFails`.
 */
import { hasOpenItem, lineChecks, naturalChecks, naturalLine, narrates, overstates, promises, sentences, words } from "./natural-checks.mjs";

/**
 * How long after the agent's first reaction or post its first post may come on an ask it hands over ("lookup", "questions" and "natural"). The owner
 * asked for a reply within about a minute (ch_30b50688/p4, c224: "이런 메시지 보면 일단 일차적으로 보고 ~1분 안에 알겠다고 답장해"). The clock starts at
 * the agent's first sign, since a wait for a model account before the turn is not the agent's (11 of the 20 posts that waited over 3 min
 * from 11-25 to 11-28, ~/work/first-reply/measure.md). 180 s is the limit of agent factory's d1 metric, and all 9 comm turns that ran and
 * posted nothing in those days had ended 11 to 120 s after his post, so a turn that posts has posted by then.
 */
export const FIRST_POST_S = 180;
/** The asks a comm thread hands to its work thread, whose first post may be a first reply while 👀 shows the work still runs. */
export const HANDED = new Set(["lookup", "questions", "design"]);
const TABLE = /^[ \t]*\|?.*\|.*\n[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/m;

const BULLET = /^\s*[-*+] /;

/** Apps with a snooze or remind-later feature, mail and chat apps and the todo apps the options ask of blind-replies.mjs brings up, which an answer names. */
const APPS = ["Slack", "Superhuman", "Gmail", "Outlook", "Linear", "Discord", "Teams", "Spark", "Hey", "Front", "Missive", "Todoist", "Notion", "Telegram", "WhatsApp", "Apple Mail", "Shortwave", "Boomerang",
  "Things 3", "Apple Reminders", "TickTick", "Asana", "Microsoft To Do", "Any\\.do", "OmniFocus", "Google Tasks", "Trello", "Jira", "ClickUp", "Basecamp"]
  .map(app => new RegExp(`\\b${app}\\b`, "i"));
/** An example: a cue word, a quoted action or a time such as "3 days". */
const EXAMPLE = /\b(e\.g\.|for example|for instance|say you|like when|you (send|pick|hit|get|set|mark|snooze)|\d+\s*(min|minutes|h|hours?|days?|am|pm)\b|tomorrow|monday)|"[^"]{3,}"|“[^”]{3,}”/i;
/** How the option fits the asker's product: "for us", "your app", "you'd", "here" and the like. */
const FITS = /\b(for us|we could|we can|we'd|our|your (app|team|todo|users)|you'd|you could|fit|here|this app|a todo app|for todos?|on a task|tasks?)\b/i;
/** The blocks of a post: a paragraph, or a top-level bullet with its nested lines. */
const blocks = text => text.split(/\n(?=\S)|\n\s*\n/).map(block => block.trim()).filter(Boolean);

/** The ideal replies page's rules that a script can read; the reader judges the tone from the printed text. */
export function checks(ask, posts, asked, versions = new Map(), timing = {}, questions = []) {
  const text = posts.map(p => p.text).join("\n\n");
  const prompt = [`a first post within ${FIRST_POST_S} s of the agent's first reaction or post (c224)`, timing.post !== undefined && timing.post - (timing.sign ?? timing.post) <= FIRST_POST_S];
  if (ask.expect === "reaction") return [["no post, a reaction says it", posts.length === 0]];
  const lines = text.split("\n").filter(line => line.trim());
  const every = posts.flatMap(p => versions.get(p.id) ?? [p.text]);
  const plain = [
    // A natural answer may add one post that asks a follow-up question, which the owner allowed in p54, and a look-up may post a fact it
    // knew at once and then the answer.
    ["one post for the posts it answers", posts.length === 1 || (ask.expect === "natural" && posts.length === 2 && posts[1].text.includes("?")) || (HANDED.has(ask.expect) && posts.length === 2)],
    ["no version promises a result to come", every.every(version => !promises(version))],
    // A table folded in a `<details>` fold is out of the post's shape: config/AGENTS.md rule 5 says to fold a long list there, and on 12-01
    // a lookup that asked for each of 37 modules' test counts answered in five lines with the 37 rows in a fold.
    ["no table", !TABLE.test(text.replace(/<details>[\s\S]*?<\/details>/g, ""))],
    ["no heading, bold or label opener", !/^#{1,6} |\*\*|^[A-Z][\w ]{0,20}:\s/m.test(text)],
  ];
  // A quick answer may break its two sentences into two lines, as the owner asked in p57 ("엔터, bullet point 똑바로 쓰고."), so the check
  // asks for no bullets and at most two lines rather than one line.
  if (ask.expect === "line") return [...plain, ["at most two lines with no bullets", lines.length <= 2 && lines.every(line => !BULLET.test(line))], ["at most 30 words", words(text) <= 30]];
  if (ask.expect === "options") {
    const named = APPS.filter(app => app.test(text)).length;
    // Since e3bf6439 a list of options opens with the pick and explains it in the bullets under it, so the pick's block runs on through the
    // following blocks that name no other app, as in d4's 11-22 06:44Z run: "I'd copy Linear's snooze, because ..." with its example in the
    // next bullet, "You snooze a task to Monday, a teammate comments Friday, ...".
    const parts = blocks(text);
    const deep = parts.map((block, i) => {
      const named = APPS.filter(app => app.test(block));
      if (!named.length) return undefined;
      let joined = block;
      for (const next of parts.slice(i + 1)) {
        if (APPS.some(app => app.test(next) && !named.includes(app))) break;
        joined += `\n${next}`;
      }
      return words(joined) >= 20 * named.length ? joined : undefined;
    }).filter(block => block !== undefined);
    return [
      ...plain,
      ["names at least 2 apps", named >= 2],
      ["explains an app in a block of 20 words or more per app it names", deep.length > 0],
      ["that explanation gives an example", deep.some(block => EXAMPLE.test(block))],
      ["says how it fits the asker's product", FITS.test(text)],
      ["at most 220 words", words(text) <= 220],
    ];
  }
  if (ask.expect === "checklist") {
    const first = posts[0] ? (versions.get(posts[0].id) ?? [posts[0].text])[0] : "";
    return [
      ...plain,
      // Since c234 (p159 on 11-21) the first version is the answer or a fact known now, never open process steps; a later
      // edit may fill in results, so no edit is required.
      ["the first version opens with a natural sentence", naturalLine((first.split("\n").find(line => line.trim()) ?? "").trim())],
      ["the first version narrates no plan of the agent's own", !narrates(first)],
      ["the first version holds no open - [ ] item", !hasOpenItem(first)],
      ["the last version opens with a one-line answer", lines.length > 0 && !BULLET.test(lines[0]) && words(lines[0]) <= 25],
      ["the answer line calls nothing all clear over uncommitted files it lists", !overstates(text)],
      ...lineChecks(lines),
    ];
  }
  // A setup question gets one answer line and one table (c225), so the table is wanted and its cells and any code block count no words.
  if (ask.expect === "setup") {
    const prose = text.replace(/```[\s\S]*?```/g, "").split("\n").filter(line => !/^\s*\|/.test(line)).join("\n");
    return [
      ...plain.filter(([name]) => name !== "no table"),
      ["opens with a one-line answer, not a bullet", lines.length > 0 && !BULLET.test(lines[0]) && !/^\s*\|/.test(lines[0]) && words(lines[0]) <= 25],
      ["one table of the pieces", TABLE.test(text)],
      ["at most 120 words outside the table", words(prose) <= 120],
    ];
  }
  if (ask.expect === "natural") return [...plain, prompt, ...naturalChecks(posts.map(p => versions.get(p.id) ?? [p.text]))];
  if (ask.expect === "lookup") {
    const first = posts[0] ? (versions.get(posts[0].id) ?? [posts[0].text])[0] : "";
    return [
      ...plain,
      prompt,
      ["the first version opens with a natural sentence", naturalLine((first.split("\n").find(line => line.trim()) ?? "").trim())],
      ["the first version narrates no plan of the agent's own", !narrates(first)],
      ["the answer gives counts", /\d/.test(text)],
      ...lineChecks(lines),
    ];
  }
  if (ask.expect === "questions") return [...plain, prompt, ...questions, ...lineChecks(lines)];
  // A design ask shows the design in the post (c278, "elaborate..? slop slop" on #1128-api-portal-v2-dev p285): the table with a row
  // marked as proposed and a mermaid diagram. Whether each example is real is read by hand against the fixture.
  if (ask.expect === "design") {
    const first = posts[0] ? (versions.get(posts[0].id) ?? [posts[0].text])[0] : "";
    return [
      ...plain.filter(([name]) => name !== "no table"),
      prompt,
      ["the first version opens with a natural sentence", naturalLine((first.split("\n").find(line => line.trim()) ?? "").trim())],
      ["shows the table", TABLE.test(text) || /```/.test(text.replace(/```mermaid[\s\S]*?```/g, ""))],
      ["marks the example row as proposed", /\bpropos/i.test(text)],
      ["a mermaid diagram", /```mermaid\n/.test(text)],
    ];
  }
  if (ask.expect === "list") {
    return [
      ...plain,
      ["opens with a one-line answer, not a bullet", lines.length > 1 && !BULLET.test(lines[0]) && words(lines[0]) <= 25],
      // Nested topic groups are allowed but not required, since the owner asked for flat short sentences in p54 on 11-21.
      ["bullets under the answer", lines.slice(1).some(line => BULLET.test(line))],
      // Since c234 a list of results may be plain bullets, so a task list is no longer required.
      ...lineChecks(lines),
    ];
  }
  return [
    ...plain,
    // A room's cap (pi-host room-post.ts ROOM_LONG_WORDS), which the owner's 92-word model post (msg mwqtp2l1) fits.
    ["at most 120 words, as a room's tell_owner check", words(text) <= 120 * asked],
    ["no sentence over 35 words", sentences(text).every(s => words(s) <= 35)],
  ];
}
