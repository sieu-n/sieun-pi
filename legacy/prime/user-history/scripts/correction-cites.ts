import { resolve } from "node:path";
import { resolveCorrection } from "../src/chat-corrections.ts";
import { autoSnsAgentDir, readLedger, repoCites } from "../src/correction-cites.ts";

/**
 * `node --import tsx scripts/correction-cites.ts`: counts the correction ids sieun-pi and auto-sns-agent cite, and prints each cite whose id
 * resolves to no record in the ledger (CORRECTIONS_LEDGER, default the chat's corrections.json). test-live/corrections-ledger.test.ts fails on any.
 */
const ledger = readLedger();
const top = Math.max(...ledger.corrections.map(entry => Number(entry.id.slice(1))));
for (const [name, dir] of [["sieun-pi", resolve(import.meta.dirname, "../../../..")], ["auto-sns-agent", autoSnsAgentDir()]] as const) {
  const cites = repoCites(dir).filter(cite => Number(cite.id.slice(1)) <= top);
  const dead = cites.filter(cite => !resolveCorrection(ledger, cite.id));
  const retired = cites.filter(cite => resolveCorrection(ledger, cite.id)?.status === "retired");
  process.stdout.write(`${name}: ${cites.length} cites of ${new Set(cites.map(cite => cite.id)).size} ids, ${dead.length} resolve to no record, ${retired.length} to a retired record\n`);
  for (const cite of dead) process.stdout.write(`  ${cite.file}:${cite.line} ${cite.id}\n`);
}
