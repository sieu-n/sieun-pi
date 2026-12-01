/** The bloat line of Settings > Skills (skills-model.ts) and of the Skills and tools duty (legacy/prime/user-history/scripts/duties/skills-and-tools.ts). */

/**
 * A SKILL.md over this many bytes is bloated: no fresh agent read past it. In the reads counted on 11-30 both real reads of the 41,600
 * character frontend skill stopped by character 12,001, 17 of 18 agents read all of a 7,842 character skill, and agents piped a 45,000
 * character skill through `head -c 6000` (~/work/p468-make-skill/for-skills-job.md, lines 1 and 2). The line was 3 times the median
 * SKILL.md of our skills until 11-30, when it moved from 14,391 to 9,918 bytes in one scan with no skill growing: a checkout that
 * fast-forwarded put 12 small skills into the median. The median still shows beside each size.
 */
export const BLOAT_BYTES = 12_000;
