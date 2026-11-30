import { CARD_LIGHTS, worst, type DutySchedule, type Light, type LightColor } from "../../lib/api/shared/duty.ts";
import { RUNS_SHOWN, type CardRun, type DutyCardRow } from "../../lib/api/shared/duty-card.ts";

/** A light's colour, or "none" where nothing was read: no run yet, a run with no such light, or a helper that failed. */
export type Tone = LightColor | "none";

/** The shared StatusDot that draws each tone, and the word a screen reader hears for it. */
export const TONE_DOT = { green: "online", amber: "away", red: "busy", none: "offline" } as const satisfies Record<Tone, string>;
export const TONE_WORDS: Record<Tone, string> = { green: "green", amber: "amber", red: "red", none: "no reading" };

export const newest = (row: DutyCardRow): CardRun | null => row.runs[0] ?? null;

/** The headline light: the first light of the newest run. */
export const headline = (row: DutyCardRow): Light | null => newest(row)?.lights[0] ?? null;

/** The card's dot: the worst light of the newest run. */
export const cardTone = (row: DutyCardRow): Tone => worst(newest(row)?.lights ?? []) ?? "none";

/** "1,305" for a number and the helper's own words for a string such as "1,305 ms". */
export const valueText = (value: Light["value"]): string => (typeof value === "number" ? value.toLocaleString("en-US", { maximumFractionDigits: 2 }) : value);

export interface RunBar { at: number; tone: Tone; value: string | null }
export interface LightRow { label: string; target: string; value: string; tone: LightColor; bars: RunBar[] }

/**
 * The lights table: one row per light of the newest run, each with that label's reading in the last 7 runs, oldest first. A run that has no
 * light of that label, or whose helper failed, gives a bar with no colour. The rows a page reads carry these runs and readings and no
 * others (shared/duty-card.ts), so a field this reads of a run must be in `cardRow` too.
 */
export function lightRows(row: DutyCardRow): LightRow[] {
  const run = newest(row);
  if (!run) return [];
  const history = row.runs.slice(0, RUNS_SHOWN).reverse();
  return run.lights.slice(0, CARD_LIGHTS).map(light => ({
    label: light.label,
    target: light.target ?? "",
    value: valueText(light.value),
    tone: light.color,
    bars: history.map(past => {
      const same = past.lights.find(other => other.label === light.label);
      return { at: past.at, tone: same?.color ?? "none", value: same ? valueText(same.value) : null };
    }),
  }));
}

/** "1 duty", "3 duties, 1 red" or "3 duties, 1 red, 1 amber": how many cards show each colour that is not green. */
export function dutiesCount(rows: readonly DutyCardRow[]): string {
  if (!rows.length) return "";
  const count = (tone: LightColor) => rows.filter(row => cardTone(row) === tone).length;
  const parts = (["red", "amber"] as const).flatMap(tone => (count(tone) ? [`${count(tone)} ${tone}`] : []));
  return [`${rows.length} ${rows.length === 1 ? "duty" : "duties"}`, ...parts].join(", ");
}

/** The schedule editor's fields: the repeat kind and the text of both inputs. `auto` leaves a new duty's daily time to the server. */
export interface ScheduleFields { repeat: "auto" | "daily" | "every"; at: string; minutes: string }

export const scheduleFields = (schedule: DutySchedule | null): ScheduleFields => ({
  repeat: schedule?.kind ?? "auto",
  at: schedule?.kind === "daily" ? schedule.at : "07:00",
  minutes: schedule?.kind === "every" ? String(schedule.minutes) : "60",
});

export const timeValid = (at: string): boolean => /^([01]\d|2[0-3]):[0-5]\d$/.test(at);
/** A number input hands its bound value back as a number, and as null while it is empty, so this reads the value through String. */
export const minutesValid = (minutes: string): boolean => /^\d+$/.test(String(minutes ?? "").trim()) && Number(minutes) >= 1;
export const fieldsValid = (fields: ScheduleFields): boolean =>
  fields.repeat === "auto" || (fields.repeat === "daily" ? timeValid(fields.at) : minutesValid(fields.minutes));

/** The schedule valid fields spell, or null for `auto`. */
export const fieldsSchedule = (fields: ScheduleFields): DutySchedule | null =>
  fields.repeat === "auto" ? null : fields.repeat === "daily" ? { kind: "daily", at: fields.at } : { kind: "every", minutes: Number(fields.minutes) };

export const sameSchedule = (left: DutySchedule | null, right: DutySchedule | null): boolean => JSON.stringify(left) === JSON.stringify(right);
