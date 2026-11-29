/** Pure helpers for the About page: the commit link of a sha, what a part's row says about its state and its version, and when an away box was read. */
import type { AboutPart, PartVersion } from "../../lib/api/types.ts";
import type { Status } from "../../lib/ui/types.ts";

export const REPO_URL = "https://github.com/sieu-n/sieun-pi";

export const commitUrl = (sha: string): string => `${REPO_URL}/commit/${sha}`;

const TIME = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const DAY_TIME = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** "4:40 PM" for a time today, else the day, "Nov 28"; the row's tooltip has both (`stampLabel`). */
export function whenLabel(at: number, now: number = Date.now()): string {
  return new Date(at).toDateString() === new Date(now).toDateString() ? TIME.format(at) : DAY.format(at);
}

/** "Nov 28, 10:48 AM". */
export const stampLabel = (at: number): string => DAY_TIME.format(at);

/**
 * What a part's row shows at its right: the dot, the words, whether they read as a fault, and the full time for the tooltip. A part between
 * runs is green after a passed run and hollow when the box records no run; a tool or a library has no dot.
 */
export function partState(part: Pick<AboutPart, "state" | "since" | "lastRun" | "wrong">, now: number = Date.now()): { dot: Status | null; text: string; wrong: boolean; title: string } {
  const since = part.since === null ? "" : ` since ${whenLabel(part.since, now)}`;
  const title = part.since === null ? "" : stampLabel(part.since);
  switch (part.state) {
    case null: return { dot: null, text: "", wrong: false, title };
    case "up": return { dot: "online", text: `Up${since}`, wrong: false, title };
    case "down": return { dot: "busy", text: since ? `Down${since}` : part.wrong ?? "Down", wrong: true, title: since ? [part.wrong, title].filter(Boolean).join(", ") : title };
    case "off": return { dot: "offline", text: "Switched off", wrong: false, title };
    case "waiting": {
      const run = part.lastRun;
      if (!run) return { dot: "offline", text: "No run recorded", wrong: false, title };
      const ran = run.at === null ? "Last run" : `Ran ${whenLabel(run.at, now)},`;
      return { dot: run.ok ? "online" : "busy", text: `${ran} ${run.ok ? "passed" : "failed"}`, wrong: !run.ok, title: [run.at === null ? null : stampLabel(run.at), run.ok ? null : part.wrong].filter(Boolean).join(", ") };
    }
  }
}

/**
 * Whether a version's commits-behind count takes the badge: it is behind and was installed over a day ago, or says no install time. A part
 * released within the day shows the count in plain text, because main moves under every fresh release: on 11-29, 20 minutes after their
 * releases, 8 of us-metal02's 15 parts with a commit read behind, sw factory by 4.
 */
export function overdue(version: Pick<PartVersion, "behind" | "installedAt">, now: number = Date.now()): boolean {
  return (version.behind ?? 0) > 0 && (version.installedAt === null || now - version.installedAt > 86_400_000);
}

/** The headings of a box's parts in the order they come, each with its rows. */
export function grouped<T extends { group: string }>(parts: readonly T[]): { group: string; parts: T[] }[] {
  const groups: { group: string; parts: T[] }[] = [];
  for (const part of parts) {
    const last = groups.at(-1);
    if (last?.group === part.group) last.parts.push(part);
    else groups.push({ group: part.group, parts: [part] });
  }
  return groups;
}

const two = (n: number): string => String(n).padStart(2, "0");

/**
 * When a box was last read, in the viewer's time: "06:00" when the read is from today, else "11-26 06:00", so a read from an earlier day
 * never looks like today's (the Mac's 11-25 read showed as "last read 06:00" on 11-27).
 */
export function readAtLabel(at: number, now: number = Date.now()): string {
  const read = new Date(at);
  const time = `${two(read.getHours())}:${two(read.getMinutes())}`;
  return read.toDateString() === new Date(now).toDateString() ? time : `${two(read.getMonth() + 1)}-${two(read.getDate())} ${time}`;
}
