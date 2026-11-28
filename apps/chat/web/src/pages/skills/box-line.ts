import type { SkillBoxState, SkillsView } from "../../lib/api/shared/skills.ts";
import { ageLabel, stampPhrase } from "../../lib/ui/datetime.ts";

export const boxName = (box: string): string => (box === "mac" ? "Mac" : box);

const when = (iso: string, now: number): string => stampPhrase(Date.parse(iso), now);

/**
 * The one line a layout shows for a box whose last scan failed, in the viewer's own time, such as "Mac was last scanned at 2:27 PM, and its
 * scans have failed since 3:00 PM." It names the scan and never says the box is offline, which only the box's agent relay link tells: a
 * scan runs over ssh, and on 11-29 this line read "asleep or offline since 9:27 PM" while Hosts read "last seen 06:13" from the relay.
 */
export function boxStateLine(box: SkillBoxState, now = Date.now()): string | null {
  if (box.state === "ok") return null;
  if (box.state === "never" || !box.lastOkAt) return `${boxName(box.box)} has not answered a scan yet.`;
  const last = when(box.lastOkAt, now);
  const scanned = `${boxName(box.box)} was last scanned ${/^\d/.test(last) ? "at " : ""}${last}`;
  return box.since ? `${scanned}, and its scans have failed since ${when(box.since, now)}.` : `${scanned}, and its last scan failed.`;
}

/** The line every layout shows for the scan its view came from and one that runs now, such as "Scanned 5h ago, and a new scan runs now." */
export function scanLine(view: Pick<SkillsView, "generatedAt" | "scan">, now = Date.now()): string | null {
  const at = view.generatedAt ? Date.parse(view.generatedAt) : Number.NaN;
  if (Number.isNaN(at)) return view.scan.running ? "The first scan runs now." : null;
  const age = ageLabel(at, now);
  return `Scanned ${age === "now" ? "just now" : `${age} ago`}${view.scan.running ? ", and a new scan runs now." : "."}`;
}
