// Prunes old release folders of an app home, such as ~/.local/share/sieun-pi-apps-chat or ~/.local/share/pi-host, and keeps each one a live process
// still uses.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/** The text of every running process that can name a folder: its cwd, exe, command line, open files and mapped files (/proc), else its command line and cwd (ps, lsof). */
export function processText(proc = "/proc") {
  if (existsSync(join(proc, "self", "maps"))) {
    const parts = [];
    const read = fn => { try { parts.push(fn()); } catch {} };
    for (const pid of readdirSync(proc).filter(name => /^\d+$/.test(name))) {
      const dir = join(proc, pid);
      read(() => readlinkSync(join(dir, "cwd")));
      read(() => readlinkSync(join(dir, "exe")));
      read(() => readFileSync(join(dir, "cmdline"), "utf8").replaceAll("\0", " "));
      read(() => readFileSync(join(dir, "maps"), "utf8"));
      read(() => { for (const fd of readdirSync(join(dir, "fd"))) read(() => readlinkSync(join(dir, "fd", fd))); });
    }
    return parts.join("\n");
  }
  const out = (command, args) => spawnSync(command, args, { encoding: "utf8" }).stdout ?? "";
  return out("ps", ["-axww", "-o", "command="]) + out("lsof", ["-nP", "-a", "-d", "cwd", "-Fn"]);
}

/**
 * The folders under `home` that a live process names in its cwd, exe, command line, open files or mapped files. A duty precheck runs from
 * `current/apps/chat`, so its cwd is the release that was current when it started. On 11-23 at 07:50Z the release of 0799d1a removed
 * release-66951ec while agent factory's d4 after-job precheck still ran in it, and its next blind set failed with MODULE_NOT_FOUND, which d4 scored
 * as 5 failed notes of 10. A pi-host kernel runs with its cwd in the project it works on, so only its command line and mapped files name its release.
 */
export function releasesInUse(home, text = processText()) {
  const prefix = realpathSync(home).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new Set([...text.matchAll(new RegExp(`${prefix}/([^/\\s]+)`, "g"))].map(match => match[1]));
}

/** The names of the `count` folders of `home` matching `pattern` with the newest mtime. */
export function newest(home, pattern, count) {
  return readdirSync(home).filter(entry => pattern.test(entry))
    .map(entry => ({ entry, at: statSync(join(home, entry)).mtimeMs }))
    .sort((a, b) => b.at - a.at).slice(0, count).map(({ entry }) => entry);
}

/** Removes each folder of `home` whose name matches `pattern`, except those in `keep` and those a live process uses. Returns the names kept for use. */
export function prune(home, pattern, keep, used = releasesInUse(home)) {
  const held = [];
  for (const entry of readdirSync(home)) {
    if (!pattern.test(entry) || keep.includes(entry)) continue;
    if (used.has(entry)) { held.push(entry); continue; }
    rmSync(join(home, entry), { recursive: true, force: true });
  }
  return held;
}
