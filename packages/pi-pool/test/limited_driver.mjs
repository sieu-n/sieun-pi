// Runs the extension's message_end on one 429 against the real pool CLI and prints the message it returns.
// node limited_driver.mjs <index.ts> <retryAfterMs>
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';

// The extension gives a report run (`limited`, `refused`) its own long limit and every other pool CLI run 10 s. At box
// load 400 to 500 a `who` run can pass 10 s, so the driver lets those runs take 120 s and leaves the report runs on the
// extension's own limit, which the SlowReport tests check.
// PI_POOL_TEST_REPORT_DELAY_S starts a report run that many seconds late inside the extension's own execFile call, as
// load does, so its limit still applies.
const REPORTS = new Set(['limited', 'refused']);
const delay = process.env.PI_POOL_TEST_REPORT_DELAY_S;
const execFile = childProcess.execFile;
childProcess.execFile = (bin, args, options, callback) => {
  if (!REPORTS.has(args[1])) return execFile(bin, args, { ...options, timeout: 120_000 }, callback);
  if (!delay) return execFile(bin, args, options, callback);
  return execFile('/bin/sh', ['-c', `sleep ${Number(delay)}; exec "$0" "$@"`, bin, ...args], options, callback);
};
syncBuiltinESMExports();

const [file, retryAfterMs] = process.argv.slice(2);
const { default: extension } = await import(pathToFileURL(file));
const handlers = new Map();
extension({ on: (name, handler) => handlers.set(name, handler), registerCommand: () => {}, appendEntry: () => {} });
const message = {
  role: 'assistant', stopReason: 'error', provider: 'anthropic', timestamp: Date.now(),
  errorMessage: "Provider rate limit exceeded (rate_limit_error, 429): This request would exceed your account's rate limit. Please try again later.",
  diagnostics: [{ type: 'provider_stream_failure', timestamp: Date.now(), details: { kind: 'rate_limit', status: 429, retryAfterMs: Number(retryAfterMs) } }],
};
const result = await handlers.get('message_end')({ type: 'message_end', message }, {});
console.log(JSON.stringify(result?.message ?? message));
process.exit(0);
