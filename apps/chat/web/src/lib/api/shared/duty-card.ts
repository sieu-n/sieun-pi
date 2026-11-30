/**
 * The duties a page reads come as its duty cards draw them (`?view=card`), and the socket's `duties` event carries the same rows. On 11-30
 * the whole answers of the 17 agents were 590 KB of JSON, and no view read 62% of it: each duty came with its newest 20 runs while the card
 * draws 7, each run with its output file's path, trigger and time taken, and the 6 runs behind the newest with targets and jobs the card
 * shows of the newest run alone. A room keeps the answer of every agent that posts in it for the names of its d-id chips, and every open
 * page got every change (~/work/p466-mac-memory/p466-fix-kept-answers/audit/duties.md).
 *
 * A script or an agent names no `view` and gets every run and field (`DutyRow`).
 */
import { CARD_LIGHTS, type Duty, type DutyRow, type DutyRun, type Light } from "./duty.ts";

/** The `view` value a page names on its duties reads and writes. */
export const VIEW_CARD = "card";

/** The Runs column draws one bar per run for the last 7 runs. */
export const RUNS_SHOWN = 7;

/** A duty as its card and its edit dialog show it; `firingCall` is there because the dialog's `set` hands it back. */
export type CardDuty = Pick<Duty, "id" | "name" | "text" | "schedule" | "helper" | "firingCall" | "status">;
/**
 * A run as the card draws it. The newest run has its lights whole, its error and its job. Each run behind it is one bar per light of the
 * newest run's table: its time, and of those lights the label, the value and the colour.
 */
export interface CardRun { at: number; lights: Light[]; error?: string; job?: { id: string; name: string }; sent?: true }
/** A duty as a page gets it: its card's fields and the runs its card draws, newest first. */
export interface DutyCardRow { duty: CardDuty; nextAt: number | null; running: boolean; runs: CardRun[] }

function cardDuty(duty: Duty): CardDuty {
  return {
    id: duty.id, name: duty.name, text: duty.text, schedule: duty.schedule, ...(duty.helper !== undefined ? { helper: duty.helper } : {}),
    ...(duty.firingCall !== undefined ? { firingCall: duty.firingCall } : {}), status: duty.status,
  };
}

function cardRuns(runs: readonly DutyRun[]): CardRun[] {
  const [newest, ...older] = runs;
  if (!newest) return [];
  const { at, lights, error, job, sent } = newest;
  const first: CardRun = {
    at, lights, ...(error !== undefined ? { error } : {}), ...(job ? { job: { id: job.id, name: job.name } } : {}), ...(sent ? { sent } : {}),
  };
  // The table has one row per light of the newest run, and a row's bar of an older run is that run's first light of the row's label.
  const labels = [...new Set(lights.slice(0, CARD_LIGHTS).map(light => light.label))];
  if (!labels.length) return [first];
  return [first, ...older.slice(0, RUNS_SHOWN - 1).map(run => ({
    at: run.at,
    lights: labels.flatMap(label => {
      const same = run.lights.find(light => light.label === label);
      return same ? [{ label, value: same.value, color: same.color }] : [];
    }),
  }))];
}

/** A duty's row as its card draws it. */
export const cardRow = (row: DutyRow): DutyCardRow => ({ duty: cardDuty(row.duty), nextAt: row.nextAt, running: row.running, runs: cardRuns(row.runs) });

/** A duties read's or write's answer with its rows as the cards draw them. */
export const cardAnswer = <Answer extends { duties: DutyRow[] }>(answer: Answer): Omit<Answer, "duties"> & { duties: DutyCardRow[] } =>
  ({ ...answer, duties: answer.duties.map(cardRow) });
