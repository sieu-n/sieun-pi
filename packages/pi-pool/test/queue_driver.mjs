// Drives the extension's turn-queue handlers (input when it has one, context, agent_end) against the
// real pool CLI in the PI_POOL_DIR this process inherits, and prints what happened.
// node queue_driver.mjs <index.ts> '<steps JSON>'
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [file, stepsJson] = process.argv.slice(2);
const steps = JSON.parse(stepsJson);
const CLI = join(new URL('.', import.meta.url).pathname, '..', 'bin', 'pi-pool');
const { default: extension } = await import(pathToFileURL(file));
const sessions = new Map();
let lockHolder;
const out = { entries: [], waits: [], context: {}, queues: {}, credential: [] };
const files = join(process.env.PI_POOL_DIR, 'driver-sessions');
mkdirSync(files, { recursive: true });

for (const step of steps) {
  const session = sessions.get(step.name);
  if (step.op === 'start') {
    const handlers = new Map();
    extension({ on: (name, handler) => handlers.set(name, handler), registerCommand: () => {},
      appendEntry: (type, data) => {
        // A stale instance throws like Prime's assertActive after a reload replaced the session's extensions.
        if (step.stale) throw new Error('This extension ctx is stale after session replacement or reload.');
        out.entries.push({ session: step.name, type, text: data.text });
      } });
    let parentSession;
    if (step.parent) {
      parentSession = join(files, `${step.parent}-file.jsonl`);
      writeFileSync(parentSession, JSON.stringify({ type: 'session', id: step.parent }) + '\n');
    }
    const header = { type: 'session', id: step.name, rlmDepth: step.depth ?? 0, ...(parentSession ? { parentSession } : {}) };
    const state = { controller: undefined, idle: true, queued: false };
    const ctx = {
      hasUI: false,
      model: { provider: 'anthropic', id: 'claude-x' },
      sessionManager: { getSessionId: () => step.name, getHeader: () => header },
      ui: { setWidget: () => {}, notify: () => {}, theme: { fg: (_c, t) => t } },
      get signal() { return state.controller?.signal; },
      isIdle: () => state.idle,
      hasPendingMessages: () => state.queued,
    };
    // Prime's per-session credential wait; `credentialApi: true` stands for a Prime that has it with load.2's two parameters, as its
    // wrapper drops a third, and `credentialApi: "options"` for load.3's, which also takes `{ waitingFor }`.
    if (step.credentialApi === "options") {
      ctx.waitForCredential = (retryAtMs, message, options) => out.credential.push({ session: step.name, retryAtMs, message, options: options ?? null });
    } else if (step.credentialApi) {
      ctx.waitForCredential = (retryAtMs, message) => out.credential.push({ session: step.name, retryAtMs, message });
    }
    // Prime's ctx.setWaiting; `waitApi: false` stands for a Prime that lacks it.
    if (step.waitApi !== false) {
      ctx.setWaiting = (label) => {
        if (step.stale) throw new Error('This extension ctx is stale after session replacement or reload.');
        out.waits.push({ session: step.name, label: label ?? null });
      };
    }
    sessions.set(step.name, { handlers, ctx, state });
  } else if (step.op === 'input') {
    await session.handlers.get('input')?.({ type: 'input', text: 'hi', source: step.source }, session.ctx);
  } else if (step.op === 'context') {
    session.state.controller = new AbortController();
    session.state.idle = false;
    const started = Date.now();
    session.pending = session.handlers.get('context')({ type: 'context', messages: [] }, session.ctx).then(() => Date.now() - started);
  } else if (step.op === 'wait') {
    const ms = await Promise.race([session.pending, new Promise((r) => setTimeout(() => r(null), step.ms))]);
    out.context[step.label] = ms;
  } else if (step.op === 'abort') {
    session.state.controller.abort();
  } else if (step.op === 'end') {
    // `queued: true` ends the run with input queued in Prime, as a steer that cut the run leaves it.
    session.state.queued = step.queued === true;
    session.state.idle = true;
    await session.handlers.get('agent_end')({ type: 'agent_end', messages: [] }, session.ctx);
  } else if (step.op === 'queue') {
    out.queues[step.label] = JSON.parse(execFileSync('/usr/bin/python3', ['-B', CLI, 'queue', '--json'], { encoding: 'utf8' }));
  } else if (step.op === 'cli') {
    execFileSync('/usr/bin/python3', ['-B', CLI, ...step.args], { encoding: 'utf8' });
  } else if (step.op === 'clock') {
    const real = Date.now;
    Date.now = () => real() + step.ms;
  } else if (step.op === 'lock') {
    // The holder keeps turns.lock until the `unlock` step, so a slow run cannot outlast a fixed hold and ask with the lock free.
    const code = 'import fcntl, os, sys\nfd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR)\nfcntl.flock(fd, fcntl.LOCK_EX)\nprint("held", flush=True)\nsys.stdin.read()';
    lockHolder = spawn('/usr/bin/python3', ['-c', code, join(process.env.PI_POOL_DIR, 'turns.lock')], { stdio: ['pipe', 'pipe', 'ignore'] });
    await new Promise((r) => lockHolder.stdout.once('data', r));
  } else if (step.op === 'unlock') {
    const exited = new Promise((r) => lockHolder.once('exit', r));
    lockHolder.stdin.end();
    await exited;
    lockHolder = undefined;
  } else if (step.op === 'move') {
    renameSync(join(process.env.PI_POOL_DIR, step.from), join(process.env.PI_POOL_DIR, step.to));
  } else if (step.op === 'queued') {
    // The run is queued once the pool lists it and the extension has shown the wait (its label, or its entry without the wait
    // API); at load 500 the label came after the pool's entry, and an abort between the two left no label to clear.
    const listed = () => JSON.parse(execFileSync('/usr/bin/python3', ['-B', CLI, 'queue', '--json'], { encoding: 'utf8' }))
      .queued.some((e) => e.session === step.name);
    const shown = () => out.waits.some((w) => w.session === step.name && w.label)
      || out.entries.some((e) => e.session === step.name && e.type === 'pi-pool-queue');
    while (!(shown() && listed())) await new Promise((r) => setTimeout(r, 100));
  } else if (step.op === 'shown') {
    // A re-ask's new place reaches the wait label after the pool answered; the next step waits for that label.
    while (!out.waits.some((w) => w.session === step.name && w.label === step.label)) await new Promise((r) => setTimeout(r, 100));
  } else if (step.op === 'sleep') {
    await new Promise((r) => setTimeout(r, step.ms));
  }
}
console.log(JSON.stringify(out));
process.exit(0);
