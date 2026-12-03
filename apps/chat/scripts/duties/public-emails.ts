/**
 * The files at sieun-pi's origin/main that hold a Claude pool login or one of the owner's own addresses, for agent factory's Area review
 * (area-review.ts `OWN_CHECKS`). github.com/sieu-n/sieun-pi is public, and on 12-02 job p526 found all 27 pool logins and his personal
 * addresses in 60 files at the tip; the cleanup of 12-03 (7607a7b9d, b7d0e58bc, fed357f67) took that to 0, and this count keeps it there:
 *   public_files_with_private_emails: the files at origin/main with such an address, target 0.
 *
 * A pool login is any address of the pool's form, claude<n>@ or claude-virev<n>@ the pool's domain. The owner's addresses and the two
 * Codex logins are matched by their sha256, so this file names none of them in public: an email-shaped word whose hash is in
 * `PRIVATE_HASHES` counts, as does any sieun+<tag> address of his gmail. Made-up fixture addresses, such as codex-b@ the Apple relay, do not.
 *
 * Usage: node <apps/chat>/scripts/duties/public-emails.ts [--repo <sieun-pi checkout>] [--ref origin/main]
 * It prints the count with each file and the kind of address it holds, never the address. It reads the ref prime-sync fetches each
 * minute and fetches nothing itself. It runs with plain node (type stripping) and imports only node: modules and files beside it.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import { light } from "./light.ts";
import { isMain } from "./main-module.ts";

/** sha256 of the lowercased address: the owner's gmail, naver and virev.ai addresses, then the two Codex logins (gmail and Apple relay). */
export const PRIVATE_HASHES: ReadonlySet<string> = new Set([
  "e2266d3eb36dbd7a8a3386777d003bc7026940c74c62a997098ac974627b9d93",
  "e434e48ce97e01d1f310a6f2022796eb3d7ff2fb6c0a756cd985e26c6bd183a6",
  "eaeafbb6087a1ff6af397d158893f2a7fb9ceef658bda56832f294b439b6dd33",
  "b1aa087b59648ad9db37ddd8c7316f6afb4571dcf80af1aec1a0599473121039",
  "1bb8a04e551da87e11955c67c44e3b13d50dcb0cd52781ca93ef31c1ea18cc1a",
]);
const POOL = /^claude(-virev)?\d+@slack\.green$/;
const OWNER_TAG = /^sieun\+[^@]+@gmail\.com$/;
const EMAIL = "[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+";
/** How many files an item names; the command prints the rest. */
const QUOTED = 5;

export type AddressKind = "pool login" | "owner address";
/** The files at the ref with each kind of address they hold, or why the checkout could not be read. */
export interface PublicEmails { ref: string; files: Map<string, Set<AddressKind>>; notMeasured?: string }
interface Flag { kind: string; sig: string; excerpt: string }

/** The kind of a private address, or undefined for any other address. */
export function addressKind(address: string, hashes: ReadonlySet<string> = PRIVATE_HASHES): AddressKind | undefined {
  const lower = address.toLowerCase();
  if (POOL.test(lower)) return "pool login";
  if (OWNER_TAG.test(lower) || hashes.has(createHash("sha256").update(lower).digest("hex"))) return "owner address";
  return undefined;
}

/** The files of `git grep -o` output, lines `<ref>:<path>:<address>`, that hold a private address. */
export function parseGrep(output: string, ref: string, hashes: ReadonlySet<string> = PRIVATE_HASHES): Map<string, Set<AddressKind>> {
  const files = new Map<string, Set<AddressKind>>();
  for (const line of output.split("\n")) {
    if (!line.startsWith(`${ref}:`)) continue;
    const rest = line.slice(ref.length + 1);
    const cut = rest.lastIndexOf(":");
    const kind = addressKind(rest.slice(cut + 1), hashes);
    if (cut <= 0 || !kind) continue;
    const path = rest.slice(0, cut);
    files.set(path, (files.get(path) ?? new Set()).add(kind));
  }
  return files;
}

/** Reads every email-shaped word of the text files at `ref` with git grep. A checkout that does not read gives a reason and no count. */
export function readPublicEmails(repo = process.env.SIEUN_PI_REPO ?? join(homedir(), "src/sieun-pi"), ref = "origin/main", hashes: ReadonlySet<string> = PRIVATE_HASHES): PublicEmails {
  let output = "";
  try {
    output = execFileSync("git", ["-C", repo, "grep", "-I", "-o", "-E", EMAIL, ref], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    // git grep exits 1 when nothing matches, which is a count of 0.
    if (failed.status !== 1) return { ref, files: new Map(), notMeasured: `git grep of ${ref} in ${repo} failed: ${String(failed.stderr ?? error).trim().slice(0, 200)}` };
  }
  return { ref, files: parseGrep(output, ref, hashes) };
}

/** What the count adds to an Area review: the number, its light, and one item naming the files when it is above 0. */
export function publicEmailReview(agentId: string, read: PublicEmails, command = `node ${join(homedir(), ".local/share/sieun-pi-apps-chat/current/apps/chat/scripts/duties/public-emails.ts")}`): { metrics: Record<string, number>; flagged: Flag[]; lights: Light[] } {
  const label = "public sieun-pi files with pool or owner emails";
  if (read.notMeasured) {
    return { metrics: {}, lights: [light(label, undefined, "<=", 0)], flagged: [{ kind: "source_error", sig: `${agentId}:public_emails:not_measured`, excerpt: `public_files_with_private_emails was not measured: ${read.notMeasured}` }] };
  }
  const count = read.files.size;
  const flagged: Flag[] = count ? [{
    kind: "public_emails", sig: `${agentId}:public_emails`,
    excerpt: `${count} file${count === 1 ? "" : "s"} at sieun-pi ${read.ref}, a public GitHub repo, hold a Claude pool login or one of the owner's addresses. ` +
      `${count > QUOTED ? `The first ${QUOTED}` : "In full"}: ${[...read.files].slice(0, QUOTED).map(([path, kinds]) => `${path} (${[...kinds].join(", ")})`).join("; ")}. ` +
      `Replace each with a made-up address today and push it. \`${command}\` prints every file.`,
  }] : [];
  return { metrics: { public_files_with_private_emails: count }, lights: [light(label, count, "<=", 0)], flagged };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { repo: { type: "string" }, ref: { type: "string" } } });
  const read = readPublicEmails(values.repo, values.ref);
  const json = { ref: read.ref, ...(read.notMeasured ? { notMeasured: read.notMeasured } : {}), files: Object.fromEntries([...read.files].map(([path, kinds]) => [path, [...kinds]])), count: read.files.size };
  process.stdout.write(`${JSON.stringify(json, null, 1)}\n`);
}
