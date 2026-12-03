/**
 * The most of a first task that `firstTask` and `sessionTitle` read. A row keeps its `firstMessage` cut to it (`keptFirst` in src/first-task.ts):
 * on 11-03 the 9,200 rows of us-metal02's session copy held 62.2 M characters of firstMessage, 60 MB of the copy's 66 MB, and the heap profile
 * of the 10:03Z start held 176 MB of its 353 MB live heap under readCopy. Cut, the same rows hold 14.8 M characters. Another box's relay cuts
 * them there before they cross the link (`FIRST_CHARS_HEADER`, src/hosts.ts). This file imports nothing, so the light hosts.ts can read it.
 */
export const FIRST_TASK_CHARS = 2000;
