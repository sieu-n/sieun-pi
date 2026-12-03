/**
 * A test agent's ownership records at its job's end. Inside its fence ~/scratch is its own folder (fence.ts `PrivateScratch`), so the
 * kernel's owner record (sieun-rules kernel-own.py) and `board.own` name a folder it made there as ~/scratch/<name>. The job's end runs
 * outside the fence (`DurableRlm.endJob`), where that path is the real ~/scratch/<name>, which may be another job's folder of the same
 * name. So before the sweep each such path is moved to the agent's own folder, which the sweep never deletes, since it is not under
 * ~/scratch, ~/work or /tmp; the test agent's archive deletes it with its agent folder. Its own `<thread>-<conversation>` folders sit in
 * the real ~/scratch and stay as they are. A real agent's records are never read here.
 */
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, normalize, relative } from "node:path";
import { inside, OWN_SCRATCH, realOf } from "./fence.ts";

/** A pi-host session's own ~/scratch folder, `<thread>-<conversation>`, which the fence binds at its real path. */
const SESSION_FOLDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-\d+)?$/;

/** Rewrites each record in `files` so a ~/scratch path outside the agent's session folders names its own folder instead; it never throws. */
export async function ownedInOwnScratch(files: readonly string[], agentDir: string, home = homedir()): Promise<void> {
  const roots = [...new Set([join(home, "scratch"), realOf(join(home, "scratch"))])];
  const own = join(realOf(agentDir), OWN_SCRATCH);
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
      const root = roots.find(root => inside(clean, root) && clean !== root);
      if (!root) return path;
      const rest = relative(root, clean);
      if (SESSION_FOLDER.test(rest.split("/")[0]!)) return path;
      moved = true;
      return join(own, rest);
    });
    if (moved) await writeFile(file, JSON.stringify({ ...record, paths })).catch(() => undefined);
  }
}
