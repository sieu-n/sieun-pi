import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readLedger } from "../src/correction-cites.ts";
import { droppedRules, printedRules, type PrintedRules } from "../src/printed-corrections.ts";
import { readFileSync } from "node:fs";

/**
 * `node --import tsx scripts/printed-corrections.ts [--write]`: prints each rule of test/fixtures/printed-corrections.json that a thread no
 * longer reads in the live ledger (CORRECTIONS_LEDGER), and with --write stores what each block prints now as the new list.
 */
const fixture = join(import.meta.dirname, "../test/fixtures/printed-corrections.json");
const ledger = readLedger();
if (process.argv.includes("--write")) {
  const rules = printedRules(ledger);
  writeFileSync(fixture, `${JSON.stringify(rules, null, 1)}\n`);
  process.stdout.write(`Wrote ${fixture}: ${Object.entries(rules).map(([block, list]) => `${block} ${list.length}`).join(", ")}\n`);
} else {
  const dropped = droppedRules(JSON.parse(readFileSync(fixture, "utf8")) as PrintedRules, ledger);
  process.stdout.write(dropped.length ? `${dropped.join("\n")}\n` : "Every printed rule still prints or has a printed kept record that holds its key words.\n");
}
