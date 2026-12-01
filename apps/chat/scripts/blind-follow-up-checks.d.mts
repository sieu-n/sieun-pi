/** The checks of blind-follow-up.mjs: blind-follow-up-checks.mjs. */
export type StoredPost = { id: string; author: "agent" | "owner"; answers?: string; versions: { at: number; text: string }[] };
export type StoredEyes = { seen: boolean; kept: boolean; noneAtEnd: boolean };
export type StoredLine = {
  task: { id: string; at: number; eyes: StoredEyes };
  followUp: { id: string; at: number; firstReplySeconds: number | null; shape: { answerFirst: boolean }; eyes: StoredEyes };
  refusedBeforeFirstReply: number | null;
  taskJobs: string[];
  followJobs: string[];
  writerOrder: { after: boolean }[];
  posts: StoredPost[];
};
export const FIRST_REPLY_S: number;
export const OPEN_ITEM: RegExp;
export function repliesTo(line: StoredLine, id: string, orNext: boolean): StoredPost[];
export function answeredAtOnce(postAt: number, replies: StoredPost[], jobs: string[]): boolean;
export function grade(line: StoredLine): [string, boolean | null][];
