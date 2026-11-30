import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bundledSkillsDir } from "@sieun-pi/pi-family/paths";

/** The vendored Prime runtime. Its `src` goes first on the kernel's PYTHONPATH, so an installed `rlm` package never shadows it. */
export const RUNTIME_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "python");
export const RUNTIME_SRC = join(RUNTIME_DIR, "src");
/**
 * The one Python skill pi-rlm keeps its own copy of: `agent_message.send` takes the optional `mode` here, and Prime's bundled copy
 * refuses it. Every other skill comes from Prime's bundle (pi-family `bundledSkillsDir()`).
 */
export const AGENT_MESSAGE_SKILL = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "agent-message");
/** Prime's bundled skills the kernel extension returns from `resources_discover`. */
export const rlmSkills = (bundled = bundledSkillsDir()): string[] => ["goal", "compact", "edit"].map(name => join(bundled, name));
/** The skills the agent bus extension returns from `resources_discover`: pi-rlm's agent-message and Prime's bundled agent-observe. */
export const busSkills = (bundled = bundledSkillsDir()): string[] => [AGENT_MESSAGE_SKILL, join(bundled, "agent-observe")];

/**
 * What Prime installs into its kernel venv before any skill (prime-agent `core/kernel/bootstrap.js`): its runtime package, here the vendored
 * copy, `dill` for state snapshots and its default packages, read from Prime's own module so the two lists cannot drift.
 */
export async function kernelPackages(): Promise<string[]> {
  const bootstrap = (await import(new URL("./core/kernel/bootstrap.js", import.meta.resolve("prime-agent")).href)) as { DEFAULT_RLM_EXTRA_UV_ARGS: string[] };
  return [RUNTIME_DIR, "dill", ...bootstrap.DEFAULT_RLM_EXTRA_UV_ARGS];
}

/**
 * Floors on dependencies of Prime's packages, installed with them. `uv pip install` keeps a dependency that already satisfies the set, so the
 * durable venv kept python-dateutil 3.0.0, which still requires six, while Prime's newer venv has 4.0.0; kernel-venv.test.ts then failed on
 * the extra six (11-25). A pin here also changes the fingerprint, so the next start installs it into an existing venv.
 */
export const KERNEL_PINS: readonly string[] = ["python-dateutil>=4"];

/** A loaded Pi skill that carries a Python package, so the kernel imports it by name at start. */
export interface PythonSkill {
  name: string;
  importName: string;
  dir: string;
  src: string;
}

/** Finds the Python package of a skill dir: `pyproject.toml` next to `SKILL.md` and `src/<name with - as _>/`, or the only package in `src/`. */
export function pythonSkillOf(name: string, dir: string): PythonSkill | undefined {
  if (!existsSync(join(dir, "pyproject.toml"))) return undefined;
  const src = join(dir, "src");
  if (!existsSync(src)) return undefined;
  const wanted = name.replace(/-/g, "_");
  if (existsSync(join(src, wanted, "__init__.py"))) return { name, importName: wanted, dir, src };
  const packages = readdirSync(src).filter(entry => existsSync(join(src, entry, "__init__.py")));
  if (packages.length === 1) return { name, importName: packages[0]!, dir, src };
  return undefined;
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", d => (output += d));
    child.stderr.on("data", d => (output += d));
    child.on("error", reject);
    child.on("exit", code => (code === 0 ? resolvePromise() : reject(new Error(`${cmd} ${args.join(" ")} exited ${code}:\n${output.slice(-3000)}`))));
  });
}

const building = new Map<string, Promise<string>>();

/**
 * What the venv holds: the package set and each skill's `pyproject.toml` by import name. Folder paths stay out, so a new Prime release
 * folder or pi-host release folder with the same packages keeps the venv; the kernel reads each skill's code from its `src` on PYTHONPATH.
 */
export function kernelFingerprint(packages: string[], skills: PythonSkill[]): string {
  const h = createHash("sha256");
  h.update(JSON.stringify(packages.map(p => (p === RUNTIME_DIR ? "<runtime>" : p))));
  h.update(readFileSync(join(RUNTIME_DIR, "pyproject.toml")));
  for (const skill of [...skills].sort((a, b) => a.importName.localeCompare(b.importName))) {
    h.update(`${skill.importName}\0${readFileSync(join(skill.dir, "pyproject.toml"), "utf8")}\0`);
  }
  return h.digest("hex");
}

async function withLock<T>(lockDir: string, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 15 * 60_000;
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > 15 * 60_000) rmSync(lockDir, { recursive: true, force: true });
      } catch {}
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockDir}`);
      await new Promise(r => setTimeout(r, 500));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

/**
 * The kernel's Python. `PI_RLM_PYTHON` wins. Otherwise pi-rlm keeps a uv venv at `<agentDir>/rlm/kernel-venv` with Prime's package set
 * (`kernelPackages`) and every Python skill installed. When that set or a skill's `pyproject.toml` changes, it installs into the same venv,
 * which only adds packages, so a kernel already running on it keeps going.
 */
export async function kernelPython(agentDir: string, skills: PythonSkill[], onProgress: (text: string) => void = () => {}): Promise<{ python: string; binDir?: string }> {
  const override = process.env.PI_RLM_PYTHON?.trim();
  if (override) return { python: override };
  const venv = join(agentDir, "rlm", "kernel-venv");
  const python = join(venv, "bin", "python");
  const marker = join(venv, ".pi-rlm-fingerprint");
  const packages = [...await kernelPackages(), ...KERNEL_PINS];
  const want = kernelFingerprint(packages, skills);
  const current = () => existsSync(python) && existsSync(marker) && readFileSync(marker, "utf8") === want;
  if (current()) return { python, binDir: join(venv, "bin") };
  let job = building.get(venv);
  if (!job) {
    mkdirSync(dirname(venv), { recursive: true });
    job = withLock(`${venv}.lock`, async () => {
      if (current()) return python;
      const env = { ...process.env, UV_PYTHON_PREFERENCE: "managed" };
      onProgress("Creating the Python kernel environment...");
      if (!existsSync(python)) await run("uv", ["venv", "--quiet", "--python", "3.11", venv], env);
      onProgress("Installing Python kernel packages...");
      await run("uv", ["pip", "install", "--quiet", "--python", python, ...packages, ...skills.map(s => s.dir)], env);
      writeFileSync(marker, want);
      return python;
    }).finally(() => building.delete(venv));
    building.set(venv, job);
  }
  await job;
  return { python, binDir: join(venv, "bin") };
}
