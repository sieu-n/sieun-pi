/**
 * The board a page reads comes without the notes of its finished steps (`?notes=open`), which the Board page draws only behind a Done fold
 * and a room's board pane never draws. On 11-29 agent factory's board was 416 KB of JSON and 139 KB with br, 313 KB of it the notes of
 * its 393 finished steps. At the owner's 200 ms round trip a first read took 1,027 ms at p50, five round trips after an idle connection,
 * and a small call sent 150 ms behind it on the same connection took 474 ms against 204 ms alone (~/work/d2-panels/summary.md). Without
 * those notes it is 100 KB and 28 KB with br, two round trips.
 *
 * A Done fold that opens reads each finished step's first sentence, which its row shows (`finishedNotes`, GET .../board/notes, 47 KB of
 * JSON for agent factory), and a click on one reads that step's whole note (GET .../board/notes/:step). An agent reads its own board with
 * no `notes` and gets every note.
 */
import type { BoardDelta, FlatPlanItem } from "./board-delta.ts";
import type { ChatBoard, PlanItem } from "./types.ts";

/** The `notes` value a page names on its board reads and writes. */
export const NOTES_OPEN = "open";

/** A step note as its row shows it: its first sentence or first line, and whether the rest is hidden. */
export interface NoteCut { text: string; cut: boolean }

/** A step note cut to its first sentence or first line, with `cut` true when the rest is hidden. */
export function firstSentence(note: string): NoteCut {
  const whole = note.trim();
  const line = whole.split(/\n/, 1)[0]!.trim();
  const match = /^.*?[.!?](?=\s|$)/.exec(line);
  const sentence = match ? match[0] : line;
  const words = sentence.split(/\s+/).filter(Boolean);
  const text = words.length > 25 ? words.slice(0, 25).join(" ").replace(/[,;:.]+$/, "") + "\u2026" : sentence;
  return { text, cut: text !== whole };
}

/** A step the board draws behind a Done fold (pages/board/model.ts `isFinished`). */
const isFinished = (step: Pick<PlanItem, "status">): boolean => step.status === "done" || step.status === "dropped";

function withoutNote<Item extends Pick<PlanItem, "status" | "note">>(item: Item): Item {
  if (!isFinished(item) || item.note === undefined) return item;
  const { note: _note, ...rest } = item;
  return rest as Item;
}

/** The board without its finished steps' notes. */
export function openNotes(board: ChatBoard): ChatBoard {
  const open = (items: readonly PlanItem[]): PlanItem[] => items.map(item => ({ ...withoutNote(item), children: open(item.children) }));
  return { ...board, plan: open(board.plan) };
}

/** A board change without its finished steps' notes, for a page that holds the board without them. */
export const openNotesDelta = (delta: BoardDelta): BoardDelta => ({ ...delta, plan: delta.plan.map((item: FlatPlanItem) => withoutNote(item)) });

/** A board read's or write's answer (`BoardView`, `BoardWrite`) without its finished steps' notes. */
export function openNotesAnswer<Answer extends { board: ChatBoard | null } | { delta: BoardDelta }>(answer: Answer): Answer {
  if ("delta" in answer) return { ...answer, delta: openNotesDelta(answer.delta) };
  return { ...answer, board: answer.board && openNotes(answer.board) };
}

function* finishedNoted(items: readonly PlanItem[]): Generator<PlanItem & { note: string }> {
  for (const item of items) {
    if (isFinished(item) && item.note) yield item as PlanItem & { note: string };
    yield* finishedNoted(item.children);
  }
}

/** Each finished step's note as its row shows it, by step id. */
export function finishedNotes(board: ChatBoard | null): Record<string, NoteCut> {
  return Object.fromEntries([...finishedNoted(board?.plan ?? [])].map(item => [item.id, firstSentence(item.note)]));
}

/** A finished step's whole note, or undefined when the board has no such step or it has no note. */
export function finishedNote(board: ChatBoard | null, step: string): string | undefined {
  for (const item of finishedNoted(board?.plan ?? [])) if (item.id === step) return item.note;
  return undefined;
}
