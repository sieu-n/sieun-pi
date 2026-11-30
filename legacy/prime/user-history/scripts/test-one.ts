// Runs `node --test` on the files it is given, for `npm run test:one` and release-chat's scoped tests.
// Every run passes --test-force-exit, because --test-timeout does not end a file that left a socket, timer or child open (10-19, d7).
// One file also runs with --test-isolation=none, because under force exit the default isolation drops trailing cases with exit 0
// (nodejs/node#64857, AGENTS.md rule 6). Several files keep the default isolation, because the suite's files share module state and
// 24 tests across 22 files failed under --test-isolation=none on 10-25.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const testFile = /\.[cm]?[jt]sx?$/;

export function testArgs(args: readonly string[]): string[] {
  const files = args.filter((arg) => !arg.startsWith("-") && testFile.test(arg));
  const isolation = files.length === 1 && !args.some((arg) => arg.startsWith("--test-isolation")) ? ["--test-isolation=none"] : [];
  return ["--import", "tsx", "--test", "--test-force-exit", "--test-timeout=120000", ...isolation, ...args];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = spawnSync(process.execPath, testArgs(process.argv.slice(2)), { stdio: "inherit" });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}
