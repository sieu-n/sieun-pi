import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runJudge } from "./python-judge.ts";

/* cell-judge.py reads an ipython cell once for both AST checks, open-truncate and cpu-burner, in one async python3 (python-judge.ts). */
const JUDGE = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "cell-judge.py");

export interface CellChecks {
	truncate: boolean;
	texts: boolean;
}

/** What cell-judge.py read: `refuse` is open-truncate's refusal or null, `texts` the texts a cell runs or null when it does not parse. */
export interface CellReading {
	refuse?: string | null;
	texts?: string[] | null;
}

/** The judge's reading of `code`, or undefined when the judge cannot run. */
export async function readCell(code: string, checks: CellChecks): Promise<CellReading | undefined> {
	const args = ["-I", "-S", "-B", JUDGE, ...(checks.truncate ? ["truncate"] : []), ...(checks.texts ? ["texts"] : [])];
	const raw = await runJudge("cell-judge", args, code);
	if (raw === undefined) return undefined;
	const value = (raw ?? {}) as Record<string, unknown>;
	const out: CellReading = {};
	if ("refuse" in value) out.refuse = typeof value.refuse === "string" ? value.refuse : null;
	if ("texts" in value) out.texts = Array.isArray(value.texts) ? value.texts.filter((t): t is string => typeof t === "string") : null;
	return out;
}
