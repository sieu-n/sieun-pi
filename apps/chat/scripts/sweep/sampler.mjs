// Samples the box while a sweep runs, so score.mjs can put a box load beside each slow call and mark calls near a chat restart.
// It writes into <run dir>:
//   load.jsonl      every 10 s: { at, load1, load5, load15, chatPid, chatStart }, from /proc/loadavg and
//                   `systemctl --user show sieun-pi-apps-chat.service -p MainPID -p ExecMainStartTimestamp`. A change of chatPid between
//                   two lines is a chat server restart inside the run.
//   pressure.jsonl  every second: { at, rig: { some, full }, chat: { some, full } }, the total stalled microseconds so far from
//                   cpu.pressure of the rig container's cgroup and of the chat server's cgroup. The growth of `some` over a window is
//                   the time at least one of the group's runnable tasks waited for a core.
// It reads only; it changes no weight, cap or pin. It ends when <run dir>/sampler.stop exists. job.sh starts it before the rig container, so
// it looks the container's cgroup up again each second until docker knows the container.
// Usage: node sampler.mjs <run dir> <rig container name>
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
const [dir, container] = process.argv.slice(2);
const stop = join(dir, "sampler.stop");
rmSync(stop, { force: true });
const sh = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: "utf8", timeout: 8000 }).trim(); } catch { return ""; } };
const cgroupOfPid = pid => { try { return readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").find(l => l.startsWith("0::"))?.slice(3) ?? ""; } catch { return ""; } };
const pressure = cgroup => {
  try {
    const text = readFileSync(`/sys/fs/cgroup${cgroup}/cpu.pressure`, "utf8");
    return { some: Number(/some .*total=(\d+)/.exec(text)?.[1] ?? 0), full: Number(/full .*total=(\d+)/.exec(text)?.[1] ?? 0) };
  } catch { return undefined; }
};
const chat = () => {
  const out = sh("systemctl", ["--user", "show", "sieun-pi-apps-chat.service", "-p", "MainPID", "-p", "ExecMainStartTimestamp", "-p", "ControlGroup"]);
  const get = k => new RegExp(`^${k}=(.*)$`, "m").exec(out)?.[1] ?? "";
  return { pid: Number(get("MainPID")), start: get("ExecMainStartTimestamp"), cgroup: get("ControlGroup") };
};
let rigCgroup = "";
const rig = () => (rigCgroup ||= cgroupOfPid(sh("docker", ["inspect", "-f", "{{.State.Pid}}", container])));
let server = chat();
const loadLine = () => {
  server = chat();
  const [load1, load5, load15] = readFileSync("/proc/loadavg", "utf8").split(" ").map(Number);
  appendFileSync(join(dir, "load.jsonl"), JSON.stringify({ at: Date.now(), load1, load5, load15, chatPid: server.pid, chatStart: server.start }) + "\n");
};
loadLine();
setInterval(loadLine, 10_000);
setInterval(() => {
  if (existsSync(stop)) { rmSync(stop, { force: true }); process.exit(0); }
  appendFileSync(join(dir, "pressure.jsonl"), JSON.stringify({ at: Date.now(), rig: rig() ? pressure(rigCgroup) : undefined, chat: pressure(server.cgroup) }) + "\n");
}, 1000);
