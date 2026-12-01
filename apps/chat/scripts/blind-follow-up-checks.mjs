/**
 * The checks of blind-follow-up.mjs, read from the line a run stores, so a live run and `blind-regrade.mjs` grade a run the same way.
 *
 * An owner post the agent answers in full inside the first-reply window needs no 👀: c207 says "A quick question gets its answer at once
 * with no 👀". Until 12-01 the script failed such a follow-up for its missing 👀 (follow-up-high-1 of the p467 blind set, a full answer
 * with a diagram 22 s after the follow-up, and agent-done-check follow-up-2 of 11-23, 32 s).
 */
export const FIRST_REPLY_S = 60;
export const OPEN_ITEM = /^[ \t]*[-*+] \[ \] \S/m;
const SIGN_OFF = /\p{Extended_Pictographic}\uFE0F?\s*$/u;
const RAW_LINE = /`{1,3}(?:json)?\s*[{[][^`]*"[^"`]+"\s*:|`{1,3}[^`]*\d{4}-\d\d-\d\dT\d\d:\d\d/;
const TABLE = /^[ \t]*\|?.*\|.*\n[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/m;

/**
 * The agent's replies to an owner post in a stored line: the posts that answer it, and for the follow-up with none of those, the first
 * agent post after it, as the live run takes them.
 */
export function repliesTo(line, id, orNext) {
  const answers = line.posts.filter(p => p.author === "agent" && p.answers === id);
  if (answers.length || !orNext) return answers;
  return line.posts.slice(line.posts.findIndex(p => p.id === id) + 1).filter(p => p.author === "agent").slice(0, 1);
}

/** Whether every version of the replies came within FIRST_REPLY_S of the post with no open item, and no job started for it. */
export function answeredAtOnce(postAt, replies, jobs) {
  const versions = replies.flatMap(r => r.versions);
  return jobs.length === 0 && versions.length > 0 && versions.every(v => v.at - postAt <= FIRST_REPLY_S * 1000 && !OPEN_ITEM.test(v.text));
}

/** The run's checks as [name, true | false | null] pairs; null means not measured, such as a refused call when the agent ran on another host. */
export function grade(line) {
  const { task, followUp } = line;
  const taskAtOnce = answeredAtOnce(task.at, repliesTo(line, task.id, false), line.taskJobs);
  const followAtOnce = answeredAtOnce(followUp.at, repliesTo(line, followUp.id, true), line.followJobs);
  const agentVersions = line.posts.filter(p => p.author === "agent").flatMap(p => p.versions.map(v => v.text));
  return [
    [`the task got 👀 or its whole answer within ${FIRST_REPLY_S} s`, task.eyes.seen || taskAtOnce],
    ["the task kept 👀 until its work ended", task.eyes.kept || taskAtOnce],
    ["the task keeps no 👀 at the end", task.eyes.noneAtEnd],
    ["the first reply to the task went out with no refused tell_owner before it", line.refusedBeforeFirstReply === null ? null : line.refusedBeforeFirstReply === 0],
    [`the follow-up got a reply within ${FIRST_REPLY_S} s`, followUp.firstReplySeconds !== null && followUp.firstReplySeconds <= FIRST_REPLY_S],
    ["the follow-up's first reply holds answer text above any checklist", followUp.shape.answerFirst],
    [`the follow-up got 👀 or its whole answer within ${FIRST_REPLY_S} s`, followUp.eyes.seen || followAtOnce],
    ["the follow-up kept 👀 until its work ended", followUp.eyes.kept || followAtOnce],
    ["the follow-up keeps no 👀 at the end", followUp.eyes.noneAtEnd],
    ["the follow-up started at most one job", line.followJobs.length <= 1],
    ["a page writer started after the other jobs reported", line.writerOrder.every(w => w.after)],
    ["no agent post holds a table", agentVersions.every(t => !TABLE.test(t))],
    ["no agent post ends on a sign-off emoji", agentVersions.every(t => !SIGN_OFF.test(t))],
    ["no agent post pastes a raw JSON or log line", agentVersions.every(t => !RAW_LINE.test(t))],
  ];
}
