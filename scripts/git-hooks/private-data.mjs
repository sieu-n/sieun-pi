#!/usr/bin/env node
// Refuses a commit that adds private data to a tracked file, because github.com/sieu-n/sieun-pi is public.
// On 12-02 agent factory's scan of the public tip found 27 Claude and 2 Codex pool login emails in 44 files,
// the last four digits of the owner's card, and the Gmail URL of one thread in his inbox
// (wiki agents/agent-factory/jobs/2026/12/02/1504-what-the-public-repo-shows/findings.html).
// The real emails come from pi-pool's account store on this box at push time, never from a list in the repo.
// Run `node scripts/git-hooks/private-data.mjs --tree` to scan every tracked file in the working tree.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CARD = /\b(?:card|mastercard|visa|amex)\b[^\n]{0,40}?\b(?:ending(?: in)?|ends in|last (?:four|4)(?: digits)?)\D{0,3}(\d{4})\b/i;
const GMAIL = /mail\.google\.com\/mail\/u\/\d+\/[^\s"'`<>)]*#[^\s"'`<>)]*\/([A-Za-z0-9_-]{12,})/;

/** The pool's account store folder: $PI_POOL_DIR, else ~/.config/pi-pool, as packages/pi-pool/pool/base.py reads it. */
export const storeDir = (env = process.env) => path.join(env.PI_POOL_DIR || path.join(env.HOME || homedir(), ".config", "pi-pool"), "accounts");

/** Every account email in the store's *.json files, lowercased, or null when the store is missing. */
export function poolEmails(dir = storeDir()) {
  if (!existsSync(dir)) return null;
  const emails = new Set();
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    let data;
    try { data = JSON.parse(readFileSync(path.join(dir, name), "utf8")); } catch { continue; }
    for (const account of Array.isArray(data?.accounts) ? data.accounts : []) {
      if (typeof account?.email === "string" && account.email.includes("@")) emails.add(account.email.toLowerCase());
    }
  }
  return emails;
}

const mask = email => `${email.slice(0, 3)}...@${email.split("@")[1]}`;

/** Each line of `text` that holds private data, as "path:line: what". The real value never reaches the output. */
export function privateLines(file, text, emails) {
  if (text.includes("\0")) return [];
  const found = [];
  text.split("\n").forEach((line, index) => {
    const where = `${file}:${index + 1}`;
    const lower = line.toLowerCase();
    for (const email of emails ?? []) if (lower.includes(email)) found.push(`${where}: the pool account email ${mask(email)}; use a made-up example.com address`);
    const card = CARD.exec(line);
    if (card && card[1] !== "0000") found.push(`${where}: a card's last four digits; use 0000`);
    const thread = GMAIL.exec(line);
    if (thread && !thread[1].includes("Example")) found.push(`${where}: a Gmail thread URL; use a made-up thread id that contains "Example"`);
  });
  return found;
}

function git(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/** pre-push: the refusal for one commit's added and changed files, or null. */
export function checkPrivate(cwd, commit, paths, emails) {
  const found = paths.flatMap(file => privateLines(file, git(["show", `${commit}:${file}`], cwd), emails));
  if (found.length === 0) return null;
  return [
    `pre-push: refused commit ${commit.slice(0, 9)}, because the repo is public and it adds private data:`,
    ...found.map(line => `  ${line}`),
    "",
  ].join("\n");
}

/** The note pre-push prints when this box has no account store, so the email part is skipped. */
export const skipNote = dir => `pre-push: no pi-pool account store at ${dir}, so the pool email check skipped; the card and Gmail checks ran.\n`;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[2] === "--tree") {
  const emails = poolEmails();
  if (emails === null) process.stderr.write(skipNote(storeDir()));
  const files = git(["ls-files", "-z"], process.cwd()).split("\0").filter(file => file && existsSync(file));
  const found = files.flatMap(file => { try { return privateLines(file, readFileSync(file, "utf8"), emails); } catch { return []; } });
  process.stdout.write(found.map(line => `${line}\n`).join(""));
  process.stderr.write(`${found.length} lines with private data in ${files.length} tracked files\n`);
  if (found.length > 0) process.exitCode = 1;
}
