/**
 * The pi-host thread whose process sent a request over loopback on this box, read from the process itself: `ss` names the process that
 * holds the other end of the request's socket, and its environment, or its nearest parent's, holds the thread a kernel tagged it with.
 * pi-host gives each kernel `PI_HOST_THREAD`, and every process a kernel starts carries `LC_PRIME_JOB=<thread>:<jobs>` and
 * `LC_PRIME_SESSION=<thread>@<host>` (pi-host owner-tag.ts), which the systemd-run shim passes into a unit, so a blind run's driver in its
 * own unit names the thread that started it too. `App.createAgent` stores it on a test agent as its maker, and the usage collector books
 * the test agent's model calls under that maker (`Agents.agentNames`): from 12-01 to 12-04 the calls of 193 test agents, $720 at list
 * price, read as 193 agents of their own and none as agent factory's, whose jobs made them. A caller on another box or one whose
 * processes carry no tag has no thread, which reads as an unknown maker.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

/** The tags that name a pi-host thread, in the order they are read: each value's thread id is the text before its first `:` or `@`. */
const TAGS = ["PI_HOST_THREAD", "LC_PRIME_JOB", "LC_PRIME_SESSION"] as const;

/**
 * Who sent a request: a pi-host thread, or the agent whose duty helper runs it. A duty helper runs in its own unit with no thread tag and
 * with DUTY_AGENT (duty-run.ts `launchHelper`); on 12-05 the test agent d11's fence probe made read as one of no known maker.
 */
export type Caller = { thread: string } | { agent: string };

const LOOPBACK = /^(?:127\.|::1$|::ffff:127\.)/;

/** The caller a process environment names: the thread of the first tag it holds, else the agent in DUTY_AGENT. */
export function callerOfEnv(environ: string): Caller | undefined {
  const env = new Map(environ.split("\0").map(pair => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)] as const));
  for (const tag of TAGS) {
    const thread = env.get(tag)?.split(/[:@]/)[0]?.trim();
    if (thread) return { thread };
  }
  const agent = env.get("DUTY_AGENT")?.trim();
  return agent ? { agent } : undefined;
}

/** The pid `ss` names as the holder of the local end `port` of a TCP connection to `serverPort`. */
async function peerPid(port: number, serverPort: number): Promise<number | undefined> {
  // ss reads every process's sockets: 0.8 to 2.6 s at a box load of 484 on 12-05. The limit only keeps a hung ss from holding the create.
  const { stdout } = await run("ss", ["-Htnp", `( sport = :${port} and dport = :${serverPort} )`], { timeout: 60_000 });
  const pid = /pid=(\d+)/.exec(stdout)?.[1];
  return pid ? Number(pid) : undefined;
}

/** The caller `pid` or its nearest parent names, stopping at pid 1 or a process that is gone. */
async function callerOfProcess(pid: number): Promise<Caller | undefined> {
  const seen = new Set<number>();
  for (let at = pid; at > 1 && !seen.has(at); ) {
    seen.add(at);
    const caller = callerOfEnv(await readFile(`/proc/${at}/environ`, "utf8").catch(() => ""));
    if (caller) return caller;
    const stat = await readFile(`/proc/${at}/stat`, "utf8").catch(() => "");
    // The fields after the command name, which sits in parentheses and may hold spaces: state, then the parent pid.
    at = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  }
  return undefined;
}

/** The pi-host thread or duty agent that sent the request on `socket`, or undefined for a caller off this box, on another OS or with no tag. */
export async function callerThread(socket: { remoteAddress?: string; remotePort?: number; localPort?: number }): Promise<Caller | undefined> {
  if (process.platform !== "linux" || !socket.remotePort || !socket.localPort || !LOOPBACK.test(socket.remoteAddress ?? "")) return undefined;
  try {
    const pid = await peerPid(socket.remotePort, socket.localPort);
    return pid === undefined ? undefined : await callerOfProcess(pid);
  } catch {
    return undefined;
  }
}
