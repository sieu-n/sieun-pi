// On 12-03 at load 400 to 520 on us-metal02, each worker-footprint.py `--inside` or `--session` call of the job-leftovers sweep took 7 to 30 s, and
// one `--inside` passed the helper's 30 s kill, so the sweep released nothing of a deleted job. The scan read every process's maps text line by
// line, about 21 MB from 840 processes, and read the arguments of about 1,550 processes of other users, root's VMs and containers among them,
// whose environment it cannot read anyway. These cases count what the scan reads, so they hold on any box at any load.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const HELPER = new URL("../src/worker-footprint.py", import.meta.url).pathname;

/** Loads worker-footprint.py, runs `--inside` on `dirs` and `--session` on a session no process has, and returns every /proc path it opened or
 * listed, the maps files whose text it decoded, and the pids `--inside` found. */
function traced(dirs: readonly string[]): { opened: string[]; parsed: string[]; inside: { pid: number; dir: string }[] } {
  const script = `
import builtins, importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location("wf", ${JSON.stringify(HELPER)})
wf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wf)
opened, parsed = [], set()
real_open, real_listdir = builtins.open, os.listdir

class Text(bytes):
    def decode(self, *args, **kwargs):
        parsed.add(self.path)
        return bytes.decode(self, *args, **kwargs)

class Maps:
    def __init__(self, file, path):
        self.file, self.path = file, path
    def __enter__(self):
        return self
    def __exit__(self, *exc):
        self.file.close()
    def read(self, *args):
        data = self.file.read(*args)
        if isinstance(data, bytes):
            data = Text(data)
            data.path = self.path
        else:
            parsed.add(self.path)
        return data
    def __iter__(self):
        parsed.add(self.path)
        return iter(self.file)

def traced_open(path, mode="r", *args, **kwargs):
    file = real_open(path, mode, *args, **kwargs)
    opened.append(str(path))
    return Maps(file, str(path)) if str(path).endswith("/maps") else file

def traced_listdir(path="."):
    opened.append(str(path))
    return real_listdir(path)

wf.open, os.listdir = traced_open, traced_listdir
table = wf.scan()
inside = wf.inside(table, json.loads(sys.argv[1]))
wf.strays(table, {"01a239cf-0000-7000-8000-000000000000"})
print(json.dumps({"opened": [path for path in opened if path.startswith("/proc/")], "parsed": sorted(parsed), "inside": [{"pid": e["pid"], "dir": e["dir"]} for e in inside]}))
`;
  return JSON.parse(execFileSync("/usr/bin/python3", ["-B", "-c", script, JSON.stringify(dirs)], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
}

test("the footprint scan reads no other user's process beyond its stat line", { skip: process.platform !== "linux" || process.getuid?.() === 0 }, () => {
  const foreign = statSync("/proc/1").uid !== process.getuid?.() ? 1 : null;
  assert.ok(foreign, "pid 1 belongs to root");
  const { opened } = traced([join(tmpdir(), "footprint-scan-none", "rig")]);
  assert.ok(opened.includes(`/proc/${foreign}/stat`), "pid 1 stays in the table for the parent walks");
  assert.deepEqual(opened.filter(path => path.startsWith(`/proc/${foreign}/`) && !path.endsWith("/stat")), [],
    "no cmdline, environ, fd or maps read of a process whose environment the scan cannot read");
});

test("--inside decodes the maps text of only the process whose maps name a wanted dir, and still finds it by a file it mapped and closed", { skip: process.platform !== "linux" }, async t => {
  const parent = mkdtempSync(join(tmpdir(), "footprint-scan-cost-"));
  const dir = join(parent, "rig");
  mkdirSync(dir);
  const lib = join(dir, "addon.node");
  writeFileSync(lib, Buffer.alloc(4096, 1));
  // The path goes in on stdin, so only the mapping names the dir: no argument, environment value, cwd or open fd does.
  const holder = spawn("/usr/bin/python3", ["-B", "-c",
    "import mmap, sys, time\npath = sys.stdin.readline().strip()\nwith open(path, 'rb') as file:\n    held = mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ)\nprint('mapped', flush=True)\ntime.sleep(600)"],
    { cwd: "/", env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => { holder.kill("SIGKILL"); rmSync(parent, { recursive: true, force: true }); });
  holder.stdin.end(lib + "\n");
  await new Promise<void>(resolve => holder.stdout.once("data", () => resolve()));
  assert.ok(readFileSync(`/proc/${holder.pid}/maps`, "utf8").includes(lib), "the holder maps the file");

  const { parsed, inside } = traced([dir]);
  assert.deepEqual(inside.filter(entry => entry.pid === holder.pid), [{ pid: holder.pid, dir }]);
  assert.deepEqual(parsed, [`/proc/${holder.pid}/maps`], "the maps text of every other process is searched as bytes and never split into lines");
});
