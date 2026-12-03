/**
 * A test agent away from sieun-pi imports every Python skill its kernel loads, on this box's real runtime release (fence.ts `Absent`).
 * On 12-03, after d60c6f1e1 showed ~/.local/share/sieun-pi-runtime as absent but for the skill links' targets, two kernels of the prompt
 * job started with "[python-skills-unavailable] aside_browser: [Errno 2] No such file or directory: ...skills/aside-browser/box/../../../
 * packages/sieun-rules/src/platform-hosts.json", and its open_tab then raised AttributeError. Here a fresh test agent at home in a plain
 * folder under ~/scratch runs the kernel's real Python under `fenceCommand`, with the skill folders on its PYTHONPATH as `rlm.ts` puts them,
 * and imports each skill; any failed import fails the test.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { RUNTIME_DIR, RUNTIME_SRC } from "../../../pi-rlm/src/core/python.ts";
import { fenceCommand, fenceOf } from "../../src/durable/test-fence.ts";
import { secretsReady } from "../../src/durable/fence.ts";

const home = homedir();
const python = join(home, ".prime", "agent", "pi-host", "durable", "rlm", "kernel-venv", "bin", "python");
const runtime = join(home, ".local", "share", "sieun-pi-runtime", "current");
const SKILLS = ["aside_browser", "websearch", "board", "wiki", "edit", "goal", "refine", "attach_image", "agent_observe", "compact", "agent_message", "rlm_heartbeat"];
/** The folders whose skills `rlm.ts` `pythonSkills` loads: his skills, Prime's bundled ones and pi-rlm's own. */
const SKILL_DIRS = [join(home, ".prime", "agent", "skills"), join(home, ".prime", "agent", "pi-host", "prime-skills"), join(dirname(RUNTIME_DIR), "skills")];

const probe = [
  "import importlib, sys",
  `names = ${JSON.stringify(SKILLS)}`,
  "errors = {}",
  "for name in names:",
  "    try: importlib.import_module(name)",
  "    except BaseException as error: errors[name] = f'{type(error).__name__}: {error}'",
  "if errors: print('[python-skills-unavailable]\\n' + '\\n'.join(f'- {k}: {v}' for k, v in errors.items()))",
  "print('imported', len(names) - len(errors), 'of', len(names))",
].join("\n");

const real = process.platform === "linux" && existsSync(python) && existsSync(runtime);

test("a fresh test agent away from sieun-pi imports every Python skill of its kernel on the real runtime", { skip: !real && "needs this box's pi-host kernel Python and sieun-pi runtime" }, async () => {
  const base = join(home, "scratch", `fence-runtime-skills-${process.pid}`);
  const cwd = join(base, "plain");
  mkdirSync(cwd, { recursive: true });
  try {
    await secretsReady(home);
    const fence = fenceOf({ agent: "ag_skills", dir: join(base, "agents", "skills") }, { cwd }, home, "linux");
    assert.ok(fence.absent, "the agent works away from sieun-pi, so the runtime reads as absent");
    const src = SKILL_DIRS.filter(existsSync).flatMap(dir => readdirSync(dir).map(name => join(dir, name, "src"))).filter(existsSync);
    const env = { ...process.env, PYTHONPATH: [RUNTIME_SRC, ...src].join(":"), PYTHONUNBUFFERED: "1" };
    const out = spawnSync(fenceCommand(fence)[0]!, [...fenceCommand(fence).slice(1), python, "-c", probe], { cwd, env, encoding: "utf8", timeout: 120_000 });
    const text = `${out.stdout}${out.stderr}`;
    assert.doesNotMatch(text, /\[python-skills-unavailable\]/, text);
    assert.match(text, new RegExp(`^imported ${SKILLS.length} of ${SKILLS.length}$`, "m"), text);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
