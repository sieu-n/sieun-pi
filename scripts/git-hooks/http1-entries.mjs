// pre-push: refuses a pushed tip that fails the http1 fetch entries check, which every chat app, :5182 chat and pi-host release runs before it switches.
// Hard limit, shared state: a main that fails it stops every one of those releases for every job.
// On 12-04 899792eb0 added apps/chat/scripts/duties/no-maker-spend.ts, whose fetch passes a signal and a body with no http1-fetch import first,
// and releases failed on it until 9c8dfe718.
// The check is entryProblems in utils/http1-fetch/entries.mjs, the function entries.test.mjs runs in the release, loaded from the pushed tip,
// or from this checkout for a tip that holds the test but not that module. It reads the tip's blobs, never the working tree.
import { spawnSync } from "node:child_process";
import module from "node:module";
import * as own from "../../utils/http1-fetch/entries.mjs";
import { importAt } from "./release-archive.mjs";

const CHECK = "utils/http1-fetch/entries.mjs";
const TEST = "utils/http1-fetch/entries.test.mjs";

const holds = (cwd, tip, file) => spawnSync("git", ["cat-file", "-e", `${tip}:${file}`], { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).status === 0;

/** The verdict for one pushed tip whose push changed `changed`: a refusal or null, and a one-line note or null. */
export async function entriesCheck(cwd, tip, changed) {
  if (!changed.some(own.reads)) return { refusal: null, note: null };
  if (!holds(cwd, tip, TEST)) return { refusal: null, note: `pre-push: no http1 fetch entries check, because ${tip.slice(0, 9)} holds no ${TEST}` };
  const started = Date.now();
  const check = holds(cwd, tip, CHECK) && typeof module.registerHooks === "function" ? await importAt(cwd, tip, CHECK) : own;
  const files = check.filesAt(cwd, tip);
  const { entries, order, uploads } = check.entryProblems(files);
  const found = [...entries, ...order, ...uploads];
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (found.length === 0) return { refusal: null, note: `pre-push: http1 fetch entries check passed on ${files.size} files in ${seconds} s` };
  return {
    refusal: [
      `pre-push: refused ${tip.slice(0, 9)}, because the http1 fetch entries check (${TEST}) fails on it, and every chat and pi-host release runs that check before it switches:`,
      ...found.map((line) => `  ${line}`),
      `Put the named import on the first line of each file, in the same push, as 9c8dfe718 did for no-maker-spend.ts.`,
      "",
    ].join("\n"),
    note: null,
  };
}
