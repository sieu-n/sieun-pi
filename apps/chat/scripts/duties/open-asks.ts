/**
 * The owner's asks that have no answer in their thread or in a later post of their agents in the room, for the duty helper `relay-posts.ts` (owner's words, #vent-dev p35, 11-03: "audit
 * every single `.env` whether they are free of secrets and all use vent as intended.", and p43, 11-30: "hello?"). vent's job did that audit
 * the same evening and its result never reached his thread: the only agent post there for 26 days, p36, was about the crawler's Scalar page.
 * `no_first_reply_3min_24h` reads a post once, in its first 24 h, so an ask that got a first reply or 👀 and then no answer was seen by nobody.
 *
 * `asksOf` lists his posts older than `ASK_AGE_MS` and newer than the window that an agent got, each with the posts after it in its thread.
 * A post in a thread is no proof of an answer, as p36 shows, so one model call per post reads his post and those posts (`askPrompt`) and
 * gives one verdict: `no_ask`, `answered`, `withdrawn` or `open`. `judgeAsks` keeps every verdict in a file by room and post. A verdict other
 * than `open` is final. An `open` one stands only when a second call agrees, and is read again only once its thread gains or edits a post (`seen`), so a day's run calls the model once
 * per post that crossed the age line and once per open thread that changed. A row with `hand: true` is a person's or a duty job's
 * correction, and no run overwrites it. A post the model gave no verdict on before the deadline is `unsorted`, never open and never
 * answered, and the next run reads it.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentStore, RoomPost } from "../../server/agent-store.ts";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import { light } from "./light.ts";

/**
 * How old his post is before it counts. Of his 365 asks of the 30 days to 11-30 that got their answer, read by a model and 97 of them by
 * hand, 98.1% had it within 12 h (p50 9 min, p90 2.7 h, p95 5.4 h, p99 18.5 h), and every question had it within 6.0 h. The 6 that came
 * later were builds that reported after 12.8 to 39.6 h, so a 12 h line flags about 1 working ask in 60, and a daily run at 06:53 KST reads
 * every ask he made before 18:53 the evening before. It would have flagged p35 on the morning of 11-04 (~/work/p446-unanswered-asks/measure.md).
 */
export const ASK_AGE_MS = 12 * 3600_000;
/** How far back his posts are read: the 30 days between p35 and "hello?" were 26, and an ask older than that is his to raise again. */
export const ASK_WINDOW_MS = 30 * 24 * 3600_000;
/** The posts after his that the model reads, and the characters of each: 30 posts of 600 characters are about 5,000 tokens a call. */
const VIEW_POSTS = 30;
const VIEW_CHARS = 600;
/** The next posts of his post's agents in other threads of the room that the model reads too. */
const ELSEWHERE_POSTS = 10;

export type AskVerdict = "no_ask" | "answered" | "withdrawn" | "open";
const VERDICTS: readonly AskVerdict[] = ["no_ask", "answered", "withdrawn", "open"];
/** One stored verdict: the post that answers (`by`), one line of why, the hash of the thread text it read, and `hand` for a correction. */
export interface AskRow { verdict: AskVerdict; by?: string; why: string; seen: string; at: number; hand?: true }
export interface AskFile { v: 1; asks: Record<string, AskRow> }
/** One of his posts with what the model reads of its thread. */
export interface Ask { key: string; room: string; roomName: string; post: RoomPost; to: string[]; eyes: boolean; after: RoomPost[]; elsewhere: RoomPost[]; seen: string }
/** One model reply to one prompt; it throws when the model gives none. The helper's is POST /api/model/complete. */
export type AskJudge = (prompt: { system: string; prompt: string }, timeoutMs: number) => Promise<string>;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)} […]` : text);

/**
 * His posts between the window and the age line that a real agent got, in real rooms, with the posts after each in its thread: a channel
 * thread's posts, a DM's next posts, any agent post that names his as the one it answers, and the next posts of its agents in the room's
 * other threads. His done mark on a thread closes nothing here: on 11-28 and 11-30 he marked #sw-factory-build p253 and #dev-ops-admin p14
 * done 2 to 4 min after posting, with the work still running. `rooms` limits the read to those rooms, and posts after `now` are left out,
 * so a replay reads a room as it stood then, except that an edited post shows its newest text.
 */
export function asksOf(store: AgentStore, now: number, opts: { ageMs?: number; windowMs?: number; rooms?: readonly string[] } = {}): Ask[] {
  const ageMs = opts.ageMs ?? ASK_AGE_MS;
  const windowMs = opts.windowMs ?? ASK_WINDOW_MS;
  const asks: Ask[] = [];
  for (const room of store.rooms.rooms) {
    if (room.archived || store.isTest(room.id) || (opts.rooms && !opts.rooms.includes(room.id))) continue;
    const posts = store.postsOf(room.id).filter(p => p.at <= now && p.deletedAt === undefined);
    const roomName = room.kind === "dm" ? `DM ${store.agentByRoom(room.id)?.name ?? room.id}` : `#${(room as { name?: string }).name ?? room.id}`;
    for (const post of posts) {
      if (post.author !== "owner" || post.testSend || post.imported || post.at < now - windowMs || post.at > now - ageMs) continue;
      const to = (post.deliveries ?? (post.delivery ? [post.delivery] : [])).filter(d => d.state === "delivered" && !d.testSend && !store.isTest(d.target)).map(d => d.target);
      if (!to.length) continue;
      const rootId = post.threadRoot ?? post.id;
      const inThread = (p: RoomPost): boolean => (room.kind === "dm" ? !p.threadRoot || p.threadRoot === rootId : p.threadRoot === rootId) || p.answers === post.id;
      const later = posts.filter(p => p.id !== post.id && inThread(p) && (p.seq > post.seq || (p.author !== "owner" && p.editedAt !== undefined && p.editedAt > post.at)));
      const named = later.filter(p => p.answers === post.id);
      const after = [...new Set([...later.slice(0, VIEW_POSTS), ...named])].sort((a, b) => a.seq - b.seq);
      // An answer can land in the thread of a newer post of his: on 11-03 #sw-factory-build p35 answered his p23 from the thread of p34.
      const elsewhere = room.kind === "dm" ? [] : posts.filter(p => p.seq > post.seq && to.includes(p.author) && !later.includes(p)).slice(0, ELSEWHERE_POSTS);
      const seen = createHash("sha1").update(JSON.stringify([post.text, [...after, ...elsewhere].map(p => [p.id, p.text])])).digest("hex").slice(0, 16);
      const eyes = (post.reactions ?? []).some(r => r.by !== "owner" && r.emoji === "👀");
      asks.push({ key: `${room.id}:${post.id}`, room: room.id, roomName, post, to, eyes, after, elsewhere, seen });
    }
  }
  return asks.sort((a, b) => a.post.at - b.post.at);
}

export const ASK_SYSTEM = [
  "You read one post the owner of a software team wrote to his AI agents in a chat room, and the posts that came after it in the same thread. You find asks that were dropped: he asked, and nothing came back.",
  "Give exactly one verdict:",
  "no_ask: his post asks for nothing that needs a result or an answer back, such as thanks, an ack, a greeting, a remark, a reaction to an answer, a thought he adds to his own earlier post, or a standing rule with nothing to report.",
  "answered: a later agent post takes up what he asked and gives him something of substance on it: the result of the work, a finding, an answer to his question, a link to the page with the result, a refusal with its reason, or a question back that he must answer first. An answer that is partial, that he may find wrong, or that covers his ask together with other posts of his still counts. So does work reported as done in different words than he used.",
  "withdrawn: he dropped or replaced the ask himself in a later post, or said to stop.",
  "open: he asked for work or asked a question, and nothing of substance on it came back. That is the case when no post follows, when the only later posts are a first reply such as \"on it\" or \"looking now\", a promise to report or a status of jobs, or when the later posts are about another subject even though they sit in the same thread.",
  "Judge whether he was left without an answer, never how good the answer is. When you are unsure between answered and open, and a later agent post is about the subject of his ask, say answered.",
  "Reply with exactly four lines, in this order. Line 1: what he asked for in the post you judge, in at most 20 words. Line 2: what the later posts gave him on that, in at most 25 words, or nothing. Line 3: the id of the post that answers, such as p36, or - when none. Line 4: the one word verdict.",
].join("\n");

const stamp = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

/** What the model reads for one ask: the room, the post to judge, and the posts after it with id, author and time. */
export function askPrompt(ask: Ask, nameOf: (author: string) => string = author => author): string {
  const line = (p: RoomPost): string =>
    `[${p.id}] ${p.author === "owner" ? "owner, a later post of his" : `agent ${nameOf(p.author)}`}, ${stamp(p.at)}Z${p.editedAt !== undefined && p.author !== "owner" ? `, edited ${stamp(p.editedAt)}Z` : ""}${p.answers === ask.post.id ? `, sent as its reply to [${ask.post.id}]` : ""}:\n${clip(p.text.trim(), VIEW_CHARS)}`;
  const reactions = (ask.post.reactions ?? []).filter(r => r.by !== "owner").map(r => `${r.emoji} by ${nameOf(r.by)}`);
  return [
    `Room: ${ask.roomName}. His post went to: ${ask.to.map(nameOf).join(", ")}.`,
    `The post you judge, [${ask.post.id}], ${stamp(ask.post.at)}Z${ask.post.images.length ? `, with ${ask.post.images.length} image${ask.post.images.length === 1 ? "" : "s"}` : ""}:\n${clip(ask.post.text.trim(), 1500)}`,
    reactions.length ? `Agent reactions on it: ${reactions.join(", ")}.` : "No agent reaction on it.",
    ask.after.length ? `Posts after it in its thread, oldest first:\n\n${ask.after.map(line).join("\n\n")}` : "No post came after it in its thread.",
    ...(ask.elsewhere.length ? [`The next posts of those agents in other threads of the room, which answer it only when they are about what this post asks:\n\n${ask.elsewhere.map(line).join("\n\n")}`] : []),
    `Judge only [${ask.post.id}].`,
  ].join("\n\n");
}

/** The verdict of a model reply, or null when its last line is none of the four words. The why is what the model wrote before it. */
export function parseAsk(text: string): Pick<AskRow, "verdict" | "by" | "why"> | null {
  const lines = text.trim().split("\n").map(l => l.trim().replace(/^(?:line\s*)?\d[.:)]\s*/i, "")).filter(Boolean);
  const verdict = VERDICTS.find(v => v === lines.at(-1)?.toLowerCase().replace(/[^a-z_]/g, ""));
  if (!verdict) return null;
  const by = lines.slice(0, -1).map(l => /^\[?(p\d+)\]?\.?$/.exec(l)?.[1]).find(Boolean);
  const why = lines.slice(0, -1).filter(l => !/^(\[?p\d+\]?\.?|-)$/.test(l)).join(" ");
  return { verdict, ...(by && verdict === "answered" ? { by } : {}), why: clip(why, 300) };
}

export function readAskFile(file: string): AskFile {
  if (!existsSync(file)) return { v: 1, asks: {} };
  const data = JSON.parse(readFileSync(file, "utf8")) as AskFile;
  if (data?.v !== 1 || typeof data.asks !== "object" || data.asks === null) throw new Error(`${file} is no ask verdict file: it needs {v: 1, asks: {"<room>:<post>": {verdict, why, seen, at}}}.`);
  return data;
}

/** Whether a stored verdict still stands for this ask: a hand row and a final verdict always, an open one while its thread reads the same. */
const stands = (row: AskRow | undefined, ask: Ask): row is AskRow => !!row && (row.hand === true || row.verdict !== "open" || row.seen === ask.seen);

/**
 * The verdict of each ask: the stored one while it stands, else one model call, `parallel` at a time until `deadline`. It returns the rows
 * by ask key and the asks it has no verdict for, and writes the new rows into `file` over a fresh read of it, so a hand row added while
 * the calls ran is kept.
 */
export async function judgeAsks(asks: readonly Ask[], file: string, judge: AskJudge, opts: { deadline: number; parallel?: number; nameOf?: (author: string) => string; now?: () => number }):
  Promise<{ rows: Record<string, AskRow>; unsorted: Ask[]; called: number; errors: string[] }> {
  const clock = opts.now ?? Date.now;
  const stored = readAskFile(file).asks;
  const rows: Record<string, AskRow> = {};
  const fresh: Record<string, AskRow> = {};
  const errors: string[] = [];
  // Newest first: a run that hits its deadline has read yesterday's posts, and the older ones wait for the next run.
  const queue = asks.filter(ask => { const row = stored[ask.key]; if (stands(row, ask)) rows[ask.key] = row; return !stands(row, ask); }).reverse();
  let called = 0;
  const worker = async (): Promise<void> => {
    for (let ask = queue.shift(); ask; ask = queue.shift()) {
      const left = opts.deadline - clock();
      if (left <= 0) { queue.unshift(ask); return; }
      called++;
      try {
        const input = { system: ASK_SYSTEM, prompt: askPrompt(ask, opts.nameOf) };
        let reply = await judge(input, left);
        let parsed = parseAsk(reply);
        // An open verdict stands only when a second read agrees: on 11-30 the first full run called 4 of 382 asks open, and 3 of them
        // had an answer by the hand check, while p35 on its 11-04 state read open in 5 of 5 runs.
        if (parsed?.verdict === "open" && opts.deadline - clock() > 0) {
          called++;
          reply = await judge(input, opts.deadline - clock());
          parsed = parseAsk(reply);
        }
        if (parsed) fresh[ask.key] = rows[ask.key] = { ...parsed, seen: ask.seen, at: clock() };
        else errors.push(`${ask.key}: the model's reply ended with no verdict: ${JSON.stringify(reply.trim().slice(-80))}`);
      } catch (error) {
        errors.push(`${ask.key}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.parallel ?? 6) }, worker));
  if (Object.keys(fresh).length) {
    const now = readAskFile(file).asks;
    for (const [key, row] of Object.entries(fresh)) if (!now[key]?.hand) now[key] = row;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, `${JSON.stringify({ v: 1, asks: now } satisfies AskFile, null, 1)}\n`);
    renameSync(`${file}.tmp`, file);
    for (const key of Object.keys(fresh)) if (now[key]?.hand) rows[key] = now[key];
  }
  return { rows, unsorted: asks.filter(ask => !rows[ask.key]), called, errors };
}

/** How far back an answer outside its ask's thread counts: a daily run reads each ask once or twice between `ASK_AGE_MS` and this age. */
export const ELSEWHERE_WINDOW_MS = 48 * 3600_000;

/**
 * The asks of the window that the model read as answered by a post of their agents in another thread of the room, and how many answered
 * asks of the window name their answering post. On 11-30 in #dev-sirocco the answer to his p1 went out with no reply target and landed in
 * the thread of his p2 (apps/chat/server/rooms.ts `markedPost`), and 9 of his asks of the 30 days before had their answer under another post.
 */
export function answeredElsewhere(asks: readonly Ask[], rows: Readonly<Record<string, AskRow>>, now: number, windowMs = ELSEWHERE_WINDOW_MS): { found: { ask: Ask; by: RoomPost }[]; read: number } {
  const found: { ask: Ask; by: RoomPost }[] = [];
  let read = 0;
  for (const ask of asks) {
    const row = rows[ask.key];
    if (ask.post.at < now - windowMs || row?.verdict !== "answered" || !row.by) continue;
    read++;
    const by = ask.elsewhere.find(p => p.id === row.by);
    if (by) found.push({ ask, by });
  }
  return { found, read };
}

/**
 * The asks count as a light (`light.ts`): red with an open ask, green at 0, amber "not measured" when no ask has a verdict, and amber at 0
 * while some asks have no verdict yet, because 0 open of 0 read is no pass.
 */
export function askLight(open: number, judged: number, unsorted: number): Light {
  const one = light(`His asks of 30 days, over ${Math.round(ASK_AGE_MS / 3600_000)} h old, with no answer in their room`, open, "<=", 0, "", judged);
  return judged && unsorted ? { ...one, value: `${open}, ${unsorted} not read yet`, color: open ? "red" : "amber" } : one;
}
