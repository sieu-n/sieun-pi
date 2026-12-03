import { parseSkillBlock } from "prime-agent";
import { FIRST_TASK_CHARS } from "./first-task-chars.ts";

/** A skill invocation stored expanded reads as what the person typed. */
export const taskText = (first: string): string => first.trimStart().startsWith("<skill") ? parseSkillBlock(first)?.userMessage ?? "" : first;
/** A row with its `firstMessage` cut to FIRST_TASK_CHARS (src/first-task-chars.ts), a skill block read as what the person typed. */
export function keptFirst<T extends { firstMessage?: string }>(row: T): T {
  const first = row.firstMessage;
  if (typeof first !== "string" || (first.length <= FIRST_TASK_CHARS && !first.trimStart().startsWith("<skill"))) return row;
  return { ...row, firstMessage: taskText(first).slice(0, FIRST_TASK_CHARS) };
}
