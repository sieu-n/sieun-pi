// Guards owner rule c74 (2026-10-15): on 10-15 the board refused slack green guy's merge step p71 for want of a For you go that c74 had already given.
import assert from "node:assert/strict";
import { test } from "node:test";
import { gateFindings, gateLine } from "../src/checkin-findings.ts";
import { applyBoardOp, BoardError, emptyBoard, needsGo, nextIds, parseBoardOps, preApproved, productRelease, releaseStep, renderOpenPlan } from "../src/shared/chat-board.ts";
import { C269_AT, C74, preApprovalText, releaseGo } from "../src/shared/release-go.ts";
import type { BoardActor, BoardOp, ChatBoard, PlanItem } from "../src/shared/types.ts";

// Owner rule c74 (2026-10-15) pre-approved every prod promote, merge or push to main until the proper launch. The case is slack green guy's p71
// on 10-15: the board refused it to doing with no answered For you todo, so todo t21 stayed up as the only path the gate took. Owner rule c269
// (2026-11-30) ended c74 for the product: where c74 and c154 disagreed he picked "The 10-22 rule: nothing reaches prod until I say go". Since
// then the standing go covers no prod release of the product (`productRelease`), so a promote step needs his answered todo again.
const T0 = "2026-10-15T00:00:00.000Z";
const T1 = "2026-10-15T00:01:00.000Z";
const P71 = "Ship: merge #225, #250, #252, #253, #254 and #255 after the owner's go on t21, then turn the reminder on in production and check one real Add to Chrome return for #250";
const T21 = "Six merges, all passing their checks. #225 turns on the 24 hour reminder email you said yes to. #252 makes main's checks finish in minutes. " +
  "#253 lets backend changes go live by themselves. #254 keeps our tests hidden until you start them. #255 shows our prices right after people connect Slack. " +
  "#250 opens the Chrome store in a small window and says 'Welcome back' when people return. #255 and #250 stay off until you start them. Merge all six?";
const RESEND = "Make a new Resend key, switch the app to it, cancel the old one and email the team the new setup";

function run(board: ChatBoard, ops: unknown[], actor: BoardActor = "agent"): ChatBoard {
  for (const op of parseBoardOps(ops)) board = applyBoardOp(board, op as BoardOp, actor, T1, nextIds(board)).board;
  return board;
}
function refused(board: ChatBoard, ops: unknown[], pattern: RegExp): void {
  assert.throws(() => run(board, ops), error => error instanceof BoardError && error.kind === "forbidden" && pattern.test(error.message));
}
const stepOf = (board: ChatBoard, id: string): PlanItem => board.plan[0]!.children.find(item => item.id === id)!;
/** Slack green guy's launch goal p1 with p2, its p71 merge step marked go needed, and p3, a step that emails people outside. */
function slackGreen(): ChatBoard {
  return run(emptyBoard(T0), [
    { op: "plan_add", text: "Launch slack.green" },
    { op: "plan_add", parent: "p1", text: P71, go: "needed", status: "blocked" },
    { op: "plan_add", parent: "p1", text: RESEND, go: "needed" },
  ]);
}
function withSwitch<T>(preapproval: typeof releaseGo.preapproval, body: () => T): T {
  const saved = releaseGo.preapproval;
  releaseGo.preapproval = preapproval;
  try { return body(); } finally { releaseGo.preapproval = saved; }
}

test("c74: the switch holds the rule's words and date and is on", () => {
  assert.equal(releaseGo.preapproval, C74);
  assert.equal(C74.rule, "c74");
  assert.equal(C74.date, "2026-10-15");
  assert.equal(C74.words, "Until the proper launch, a merge or push to main in our own tooling, such as sieun-pi, needs no go and no todo.");
});

test("c269: the standing go's text leads with the owner's words, pre-approves no prod release of the product and keeps c154's exceptions", () => {
  const text = preApprovalText(C74);
  assert.ok(text.startsWith('Owner rule c269 (2026-11-30): "The 10-22 rule: nothing reaches prod until I say go". No prod release of the product ships until he answers its For you todo with a go'));
  assert.match(text, /a promote, a prod deploy, or a merge or push to auto-sns-agent's main/);
  assert.match(text, /the release owner asks him before each promote \(c154\)/);
  assert.match(text, /Only crawler, observability dashboard and demo\.virev\.ai deploys ship to prod without him, and Slack Green PRs merge once checks pass \(c214\)/);
  assert.ok(text.endsWith(`Owner rule c74 (2026-10-15): ${C74.words}`));
  assert.doesNotMatch(text, /pre-approves every prod promote|promotes as soon as staging checks out|never wait for one/);
});

test("c74: slack green guy's merge step naming six PRs moves to doing and done with no For you todo", () => {
  const board = slackGreen();
  assert.equal(needsGo(stepOf(board, "p2")), false);
  const doing = run(board, [{ op: "plan_update", id: "p2", status: "doing" }]);
  assert.equal(stepOf(doing, "p2").status, "doing");
  assert.equal(stepOf(run(doing, [{ op: "plan_update", id: "p2", status: "done" }]), "p2").status, "done");
  for (const text of ["gh pr merge 254 --squash", "Push the fix to main", "Push sieun-pi to main", "Enable auto-merge on PR #126", "Merge PR #12 into production"]) {
    assert.equal(preApproved(text), true, text);
    assert.equal(needsGo({ text }), false, text);
    assert.equal(needsGo({ text, go: "needed" }), false, text);
  }
  assert.doesNotMatch(renderOpenPlan(board), /p2 [^\n]*needs owner's go/);
  assert.deepEqual(gateFindings(run(board, [{ op: "plan_update", id: "p2", status: "done" }]), []).filter(gate => gate.item.id === "p2"), [], "no merges_without_go breach");
});

test("c269: the standing go covers no prod release of the product, marked or not", () => {
  // Marked or not: the step's own action is a promote or a ship to prod.
  for (const text of ["Promote staging to prod", "Promote 114", "Promote 17 puts the creator record rebuild fixes on prod", "Decide: promote to production (owner)",
    "Run pnpm release --promote-only for staging a41c7d9", "Ship the search count fix to prod", "Deploy the portal redesign to production"]) {
    assert.equal(productRelease(text), true, text);
    assert.equal(preApproved(text), false, text);
    assert.equal(needsGo({ text }), true, text);
    assert.equal(needsGo({ text, go: "needed" }), true, text);
  }
  // Marked by the chat: the text moves something to prod or into the real app.
  for (const text of ["Ship: put the Watchlist fixes on staging, then prod, after their checks pass", "Ship: tonight's release to prod, so posts work for about 8,700 Watchlist accounts",
    "Ship the Instagram downloader page fix to the real search app after its CI probe and land slot", "Move the picked Staging versions into the real app", "Push the release pin to auto-sns-agent's main"]) {
    assert.equal(preApproved(text), false, text);
    assert.equal(needsGo({ text, go: "needed" }), true, text);
  }
  // c154's three exceptions and a text that names prod only as the place of a problem stay covered.
  for (const text of ["Deploy the crawler to prod", "Ship the obs alert rules to prod", "Deploy demo.virev.ai to prod", "Fix: prod Instagram ok reads 17.95/s against 99/s; land the root fix",
    "Promote fails in seconds when dispatched from the wrong branch, not 19 minutes in"]) {
    assert.equal(productRelease(text) || releaseStep(text), false, text);
    assert.equal(needsGo({ text }), false, text);
    assert.equal(needsGo({ text, go: "needed" }), false, text);
  }
  for (const text of ["Read the prod logs for the 502s", "Stop side deploys from dropping containers into prod's project", "Compare the staging index to prod"]) {
    assert.equal(needsGo({ text }), false, `an unmarked step that names prod is no release: ${text}`);
  }
});

test("c269: a promote step shows as needing his go, and one done with no go is a breach the check-in counts", () => {
  const board = run(emptyBoard(T0), [{ op: "plan_add", text: "Release 114" }, { op: "plan_add", parent: "p1", text: "Promote staging to prod" }]);
  assert.match(renderOpenPlan(board), /p2 [^\n]*needs owner's go/);
  const doing = run(board, [{ op: "plan_update", id: "p2", status: "doing" }]);
  assert.deepEqual(gateFindings(doing, []).map(gate => `${gate.kind} ${gate.item.id}`), ["go_missing p2"]);
  const done = run(doing, [{ op: "plan_update", id: "p2", status: "done" }]);
  assert.deepEqual(gateFindings(done, []).map(gate => `${gate.kind} ${gate.item.id}`), ["merges_without_go p2"]);
  assert.match(gateLine(gateFindings(done, [])[0]!), /no owner go that names the prod release/);
  assert.deepEqual(gateFindings(done, [], undefined, () => C269_AT + 1).map(gate => gate.kind), ["merges_without_go"], "done after c269");
  assert.deepEqual(gateFindings(done, [], undefined, () => C269_AT - 1), [], "a promote done under c74, before c269, is no breach");
  assert.deepEqual(gateFindings(done, [], undefined, () => undefined), [], "a promote already done when the check-in first saw it is no breach");
  const asked = run(board, [{ op: "todo_add", text: "Promote 114 carries the search count fix. Promote it to prod?", choices: ["Go: promote 114", "Not yet"], step: "p2" }]);
  const answered = run(asked, [{ op: "todo_update", id: "t1", reply: "Go: promote 114", done: true }], "owner");
  assert.doesNotMatch(renderOpenPlan(answered), /p2 [^\n]*needs owner's go/);
  assert.deepEqual(gateFindings(run(answered, [{ op: "plan_update", id: "p2", status: "done" }]), []), [], "his answered go clears it");
});

test("c74: with the switch off the step needs the owner's go on a todo naming each PR", () => {
  withSwitch(null, () => {
    const board = slackGreen();
    assert.equal(needsGo(stepOf(board, "p2")), true);
    const asked = run(board, [{ op: "todo_add", text: T21, choices: ["Go: merge all six", "Not yet"], step: "p2" }]);
    const answered = run(asked, [{ op: "todo_update", id: "t1", reply: "Go: merge all six", done: true }], "owner");
    assert.equal(stepOf(run(answered, [{ op: "plan_update", id: "p2", status: "doing" }]), "p2").status, "doing");
  });
});

test("c74 control: a step that sends an email still needs its todo, and an email ask stays allowed", () => {
  const board = slackGreen();
  assert.equal(preApproved(RESEND), false);
  assert.equal(needsGo(stepOf(board, "p3")), true);
  const asked = run(board, [{ op: "todo_add", text: "Can I make a new Resend key and email the team the new setup?", choices: ["Go: make a new one", "Not yet"], step: "p3" }]);
  const answered = run(asked, [{ op: "todo_update", id: "t1", reply: "Go: make a new one", done: true }], "owner");
  assert.equal(stepOf(run(answered, [{ op: "plan_update", id: "p3", status: "doing" }]), "p3").status, "doing");
  assert.equal(preApproved("Publish the extension to the Chrome web store"), false, "a public release keeps its todo");
});
