/**
 * The skills DB's work off the serving thread (skills-db.ts `ingestOffThread`, `ingestFileOffThread` and `viewOffThread`), on a connection
 * of its own: one ingest of the inventory in `workerData` or of the inventory file it names, which may wait 5 s for chat.sqlite's write
 * lock, or one build of the view as JSON texts (`listedView`), then one message with the result or the error.
 */
import { readFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { listedView, platformOf, SkillsDb, type PlatformAnswer, type SkillsDbConfig } from "./skills-db.ts";

const { config, platform, raw, file, view } = workerData as { config: SkillsDbConfig; platform?: PlatformAnswer; raw?: unknown; file?: string; view?: true };
const db = new SkillsDb(config, { run: async () => [], undo: async () => [] }, line => parentPort!.postMessage({ log: line }), 5000);
if (platform) db.platform = platformOf(platform);
try {
  parentPort!.postMessage(view ? { view: listedView(db.viewWithoutScan()) } : { result: db.ingest(file === undefined ? raw : JSON.parse(readFileSync(file, "utf8"))) });
} catch (error) {
  parentPort!.postMessage({ error: error instanceof Error ? error.stack ?? error.message : String(error) });
} finally {
  db.close();
}
