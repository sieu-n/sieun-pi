/**
 * The owner's standing go on merges and pushes to main (c74), which c269 ends for the product (`narrowedBy`): no prod release of the product
 * ships until he says go, and c74 still covers our own tooling's repos. While `preapproval` is set, a PR merge or a push to main or master
 * needs no For you todo: the briefs say so, and the check-in does not count such a step as waiting for his go. An outside send (c37) and a
 * public release keep their todo. When an owner rule after launch takes the standing go back, set `preapproval` to null and the briefs carry the c49 text.
 */
export interface PreApproval { readonly rule: string; readonly date: string; readonly words: string; readonly narrowedBy?: string }

export const C74: PreApproval = {
  rule: "c74",
  date: "2026-10-15",
  words: "Until the proper launch, a merge or push to main in our own tooling, such as sieun-pi, needs no go and no todo.",
  narrowedBy: "Owner rule c269 (2026-11-29): \"The 10-22 rule: nothing reaches prod until I say go\". No prod release of the product ships " +
    "until he answers its For you todo with a go: a promote, a prod deploy, or a merge or push to auto-sns-agent's main. A job's work ends at " +
    "staging, and the release owner asks him before each promote (c154). Only crawler, observability dashboard and demo.virev.ai deploys ship " +
    "to prod without him, and Slack Green PRs merge once checks pass (c214).",
};

export const releaseGo: { preapproval: PreApproval | null } = { preapproval: C74 };

/** When the owner gave c269. A promote step done before it was done under c74's pre-approval, so the check-in counts no breach for it. */
export const C269_AT = Date.parse("2026-11-29T20:03:02.842Z");

/**
 * The later rule that narrows the standing go, then the standing go in the words of its rule with its id and date. The narrowing rule comes
 * first because a missed one ships prod: on 10-25 the Vent gateway duty told its chat to close the owner's prod deploy todo t15 and ship prod
 * Vent itself under c74, because no brief named c154.
 */
export const preApprovalText = (preapproval: PreApproval): string =>
  (preapproval.narrowedBy ? `${preapproval.narrowedBy} ` : "") + `Owner rule ${preapproval.rule} (${preapproval.date}): ${preapproval.words}`;
