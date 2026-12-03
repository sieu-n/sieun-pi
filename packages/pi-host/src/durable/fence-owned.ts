/**
 * A test agent's ownership records at its job's end. Inside its fence ~/scratch is its own folder (fence.ts `PrivateScratch`), so the
 * kernel's owner record (sieun-rules kernel-own.py) and `board.own` name a folder it made there as ~/scratch/<name>. The job's end runs
 * outside the fence (`DurableRlm.endJob`), where that path is the real ~/scratch/<name>, which may be another job's folder of the same
 * name. So before the sweep each such path is moved to the agent's own folder beside its agent folder (own-ledger.ts `ownFolder`), which the sweep never deletes, since it is not under
 * ~/scratch, ~/work or /tmp. After the sweep `removeOwnScratch` deletes those paths there, and the job's own `<thread>-<conversation>`
 * folder there, the empty mount point of the real one, as a real job's end deletes its ~/scratch folders. Before, both stayed until the
 * agent's archive, and a test agent read that board.own's "Its end deletes these paths" did not hold (p551, 12-03). A real agent's records
 * are never read here.
 */
import { lstatSync, realpathSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, normalize, relative } from "node:path";
import { inside, OWN_SCRATCH, realOf } from "./fence.ts";
import { ownFolder } from "./own-ledger.ts";

/** A pi-host session's own ~/scratch folder, `<thread>-<conversation>`, which the fence binds at its real path. */
const SESSION_FOLDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-\d+)?$/;

/**
 * Rewrites each record in `files` so a ~/scratch path outside the agent's session folders names its own folder instead, and returns each
 * path in its own folder the records name, for `removeOwnScratch` after the sweep. It never throws.
 */
export async function ownedInOwnScratch(files: readonly string[], agentDir: string, home = homedir()): Promise<string[]> {
  const roots = [...new Set([join(home, "scratch"), realOf(join(home, "scratch"))])];
  const own = join(ownFolder(realOf(agentDir)), OWN_SCRATCH);
  const mine: string[] = [];
  for (const file of files) {
    let record: { paths?: unknown } | null;
    try {
      record = JSON.parse(await readFile(file, "utf8")) as { paths?: unknown } | null;
    } catch {
      continue;
    }
    if (!record || !Array.isArray(record.paths)) continue;
    let moved = false;
    const paths = record.paths.map((path: unknown) => {
      if (typeof path !== "string") return path;
      const clean = normalize(path).replace(/\/+$/, "");
      if (inside(clean, own) && clean !== own) mine.push(clean);
      const root = roots.find(root => inside(clean, root) && clean !== root);
      if (!root) return path;
      const rest = relative(root, clean);
      if (SESSION_FOLDER.test(rest.split("/")[0]!)) return path;
      moved = true;
      mine.push(join(own, rest));
      return join(own, rest);
    });
    if (moved) await writeFile(file, JSON.stringify({ ...record, paths })).catch(() => undefined);
  }
  return mine;
}

/**
 * Deletes each of `paths` in the agent's own ~/scratch folder and its `folders` there by name, and returns the ones it deleted. A path
 * whose real place, links resolved, is outside that folder, or is the folder itself, stays, and so does every path when the folder is a
 * link: a link in it that points outside is never followed, and the real ~/scratch is never reached. It never throws.
 */
export async function removeOwnScratch(paths: readonly string[], agentDir: string, folders: readonly string[]): Promise<string[]> {
  const named = join(ownFolder(realOf(agentDir)), OWN_SCRATCH);
  let own: string;
  try {
    own = realpathSync(named);
  } catch {
    return [];
  }
  if (own !== named) return [];
  const removed: string[] = [];
  for (const path of new Set([...paths, ...folders.map(name => join(own, name))])) {
    const at = ownPlace(path, own);
    if (!at) continue;
    try {
      await rm(at, { recursive: true, force: true });
      removed.push(path);
    } catch {
      // Kept: the agent's archive deletes its folder.
    }
  }
  return removed;
}

/** The place to delete for `path` in `own`, its parent's links resolved, or undefined when it is missing or its real place leaves `own`. */
function ownPlace(path: string, own: string): string | undefined {
  const clean = normalize(path).replace(/\/+$/, "");
  if (!inside(clean, own) || clean === own) return undefined;
  try {
    const at = join(realpathSync(dirname(clean)), basename(clean));
    if (!inside(at, own) || at === own) return undefined;
    lstatSync(at);
    const target = realpathSync(at);
    return inside(target, own) && target !== own ? at : undefined;
  } catch {
    return undefined;
  }
}
