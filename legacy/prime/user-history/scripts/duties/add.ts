import { existsSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ChatLabels } from "../../src/chat-labels.ts";
import { DutyStore } from "../../src/chat-duty-store.ts";
import { chatPoolPriority } from "../../src/chat-pool-priority.ts";
import { morningTime, upsertDuty } from "../../src/shared/chat-duties.ts";
import { liveFolder } from "../../src/chat-duty-job.ts";
import { appsChatDuties, dutiesCall } from "./apps-chat.ts";

/**
 * `node --import tsx scripts/duties/add.ts <chatId> <duty.json> [--data-dir <dir>]`: adds the duty to the chat, or updates the definition of the
 * chat's duty with the same name and keeps its run state, so running it twice changes nothing. The server picks it up at its next 30 s tick.
 * A relative `precheck.cwd` is resolved against the duty file's folder, so a checked-in duty names no home path. A relative duty file is
 * read from the shell's `$PWD` when that names the same file, so a duty added from inside `~/.local/share/sieun-pi-chat/current` keeps
 * `current` in its cwd instead of the release folder it pointed at, which a later release prunes. A cwd that still names a release folder, from an
 * absolute duty path or a shell that cd'd into the release itself, is stored through `current` (`liveFolder`): on 11-13 a job cd'd into the
 * realpath of current, so d3 kept release-0c9370a and its 06:01 run on 11-15 failed with spawn /bin/sh ENOENT after the prune.
 * Name a duty by the system it looks after, in two to four plain words, like "Chat system", never "<something> health" (c38). Mark one headline
 * metric (`"headline": true`) and keep up to 3 supporting ones; a duty with more is saved, and its verdict counts every metric while its run
 * summary and card ask the chat to rework it (`shapeNote`).
 * Leave out `schedule` and a new duty runs daily at a random free morning minute in its chat's priority band (`morningTime`; the chat's
 * sidebar label in labels.json, none is high), and an update keeps the duty's schedule. Keep a duty daily unless the owner asks for another
 * cadence (c66). It prints the schedule and the chat's priority.
 * A chat the new chat holds (a :5184 agent or thread, `apps-chat.ts`) gets the duty through its `POST /api/agents/:id/duties {action: "set"}`,
 * which upserts it by name or id at a free morning minute. Its duty file is `{ name, text, schedule?, helper? }` (`parseDutyInput` in
 * apps/chat web/src/lib/api/shared/duty.ts), and the server answers 400 to Prime's fields, such as `precheck` or `metrics`. With
 * `--data-dir`, add.ts writes that Prime store and skips the new chat.
 */
const FLAGS = ["--data-dir"] as const;
const args = process.argv.slice(2);
const flags = new Map<string, string>();
const positional: string[] = [];
for (let index = 0; index < args.length; index++) {
  const arg = args[index]!;
  if ((FLAGS as readonly string[]).includes(arg)) flags.set(arg, args[++index] ?? "");
  else positional.push(arg);
}
const dataDir = flags.has("--data-dir") ? resolve(flags.get("--data-dir")!) : join(homedir(), ".prime/agent/browser-chat");
const [chatId, file] = positional;
if (!chatId || !file) {
  process.stderr.write("usage: add.ts <chatId> <duty.json> [--data-dir <dir>]\n");
  process.exit(2);
}
const definition: unknown = JSON.parse(await readFile(file, "utf8"));
const precheck = (definition as { precheck?: { cwd?: unknown } }).precheck;
if (typeof precheck?.cwd === "string") precheck.cwd = liveFolder(resolve(dirname(shellPath(file)), precheck.cwd));
const missing = typeof precheck?.cwd === "string" ? precheckMisses(precheck.cwd, (precheck as { command?: unknown }).command) : [];
if (missing.length) {
  process.stderr.write(`refused ${file}: precheck ${missing.join(", ")} not found from ${precheck!.cwd}\n`);
  process.exit(1);
}
const name = (definition as { name?: string }).name;
const appsChat = flags.has("--data-dir") ? null : await appsChatDuties(chatId);
if (appsChat) {
  const { duties, result } = await dutiesCall(appsChat, { action: "set", duty: definition }).catch((error: unknown) => {
    process.stderr.write(`refused ${file}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
  const schedule = duties.find(row => row.duty.name === name?.trim())?.duty.schedule;
  const when = !schedule ? "" : schedule.kind === "daily" ? ` daily ${schedule.at}` : ` every ${schedule.minutes} min`;
  process.stdout.write(`${result} "${name}" in ${chatId}${when}, on the new chat ${appsChat}\n`);
  process.exit(0);
}
const store = new DutyStore(dataDir);
const priority = chatPoolPriority((await new ChatLabels(join(dataDir, "labels.json")).snapshot()).threads[chatId]?.priority ?? 0);
const taken = new Set<string>();
for (const chat of await store.chats()) for (const duty of await store.list(chat)) if (duty.schedule.kind === "daily") taken.add(duty.schedule.at);
const now = Date.now();
const { result, schedule } = await store.update(chatId, duties => {
  const result = upsertDuty(duties, definition, now, morningTime(taken, priority, Math.random));
  return { result, schedule: duties.find(duty => duty.name === name?.trim())!.schedule };
}).catch((error: unknown) => {
  process.stderr.write(`refused ${file}: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
const when = schedule.kind === "daily" ? `daily ${schedule.at}` : `every ${schedule.minutes} min`;
process.stdout.write(`${result} "${name}" in ${chatId} ${when}, priority ${priority}\n`);

function shellPath(path: string): string {
  const pwd = process.env.PWD;
  if (isAbsolute(path) || !pwd || !isAbsolute(pwd)) return resolve(path);
  const logical = resolve(pwd, path);
  try {
    return realpathSync(logical) === realpathSync(path) ? logical : resolve(path);
  } catch {
    return resolve(path);
  }
}

/** What the precheck needs and cannot find from `cwd`: the cwd itself, a script argument, or tsx for `--import tsx`. Empty when it can start. */
function precheckMisses(cwd: string, command: unknown): string[] {
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return ["cwd"];
  if (!Array.isArray(command)) return [];
  const argv = command.filter((arg): arg is string => typeof arg === "string");
  const misses = argv.filter(arg => /^[^\s-]\S*\.(?:[cm]?[jt]s|py|sh)$/.test(arg) && !existsSync(resolve(cwd, arg)));
  const tsx = argv.some((arg, index) => arg === "--import=tsx" || (arg === "--import" && argv[index + 1] === "tsx"));
  if (tsx) {
    try { createRequire(join(cwd, "noop.js")).resolve("tsx"); }
    catch { misses.push("tsx"); }
  }
  return misses;
}
