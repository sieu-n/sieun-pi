import { spawn } from "node:child_process";
import { log } from "./log.ts";

/*
 * Runs a guard's Python judge as an async child and returns the JSON on its last stdout line. Until 12-06 the guards ran their judges
 * through spawnSync, which blocks the worker's event loop until Python exits: at 12-05 23:18:22Z worker cc9a5674f830 on us-metal02 stalled
 * 6.1 s, 35% of it in open-truncate's spawnSync, while CI held 43.6 of 80 cores and 4.46 GB of agent memory sat in swap.
 */
const TIMEOUT_MS = 10000;

/** The parsed last stdout line, or undefined when python3 fails, times out or prints no JSON; `tag` names the guard in the log. */
export function runJudge(tag: string, args: string[], input: string, env?: NodeJS.ProcessEnv): Promise<unknown> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		const fail = (why: string) => {
			log(tag, `judge failed, failing open :: ${why.slice(0, 500)}`);
			resolve(undefined);
		};
		const child = spawn("python3", args, { stdio: ["pipe", "pipe", "pipe"], timeout: TIMEOUT_MS, ...(env ? { env } : {}) });
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
		child.on("error", (error) => fail(String(error)));
		child.on("close", (status, signal) => {
			if (status !== 0) return fail(`exit ${status ?? signal} ${stderr}`);
			try {
				resolve(JSON.parse(stdout.trim().split("\n").at(-1) ?? ""));
			} catch (error) {
				fail(`${String(error)} ${stdout}`);
			}
		});
		child.stdin.on("error", () => undefined);
		child.stdin.end(input);
	});
}
