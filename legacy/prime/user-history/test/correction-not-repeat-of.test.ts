// On 11-23 at 19:45Z Crawler VP called correction_add four times with the owner's media words, and each retry named one id in notRepeatOf.
// The match then moved the repeat between c229 and c230, the two records of theme "crawler egress", and the last call left c229 reopened.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyCorrection, correctionResult, parseCorrectionCall, type Correction, type Ledger } from "../src/chat-corrections.ts";

const crawlerVp = { id: "01a115e2-9544-7204-b8db-8ce4d5319048", name: "Crawler VP" };
const record = (id: string, at: string, words: string, rule: string): Correction => ({ id, at, chat: crawlerVp, words, rule, enforcedBy: "brief", ref: "brief",
  status: "active", theme: ["crawler", "egress"], repeats: [] });
const ledger = (): Ledger => ({ corrections: [
  record("c229", "2026-11-20T07:25:00.000Z", "설마 그냥 서버 ip로 하는거야? 씨발새끼? / who's fucking decision was this",
    "Never move crawls or logged-in accounts onto our own server IPs as a workaround for a lapsed paid proxy without the owner's explicit approval; raise the lapse with him as a decision. \"Do whatever it takes, grind\" is not approval."),
  record("c230", "2026-11-20T10:26:00.000Z", "NEVER EVER FUCKING RUN WITHOUT PROXY JUST STOP FOR NOW",
    "No crawl or platform read ever leaves without a paid proxy: no server IP, no direct() read, no pre-lapse exception. While the proxy is lapsed, crawling stays stopped until the owner picks a proxy; don't renew or re-ask meanwhile."),
] });
const words = "Images/Video download should NEVER EVER pass through Geonode. it's a rule are we doing so?? / setup Crawler guy, and fix that. fetching media straight from Instagram's CDN works no issue. / crawler관련된 모든 문서에 써놔";
const media = { words, theme: "crawler egress", enforcedBy: "brief", ref: "#dev-app-search-prospect p63 mwto3ob0, p65 mwto4rot, p68 mwto69q9",
  rule: "Every image and video fetch (downloads, covers, avatars, thumbnails, live plays) goes straight from our box to the platform CDN with no login and no proxy, never through GeoNode. It is the one exception to the no-proxy stop (c229, c230), and every other platform read still needs the paid proxy. The rule is written into every crawler doc." };
const calls = [media, { ...media, notRepeatOf: "c230" }, { ...media, notRepeatOf: "c229" }, { ...media, notRepeatOf: "c230" }];

test("a call that names notRepeatOf is a new rule, never a repeat of the other record of its theme (Crawler VP, 11-23 19:45Z)", () => {
  const book = ledger();
  const outcomes = calls.map((call, index) => applyCorrection(book, parseCorrectionCall(call), crawlerVp, `2026-11-23T19:45:${10 + index}.000Z`));
  assert.deepEqual(outcomes.map(outcome => `${outcome.kind} ${outcome.entry.id}`), ["repeat c230", "added c231", "known c231", "known c231"]);
  const byId = Object.fromEntries(book.corrections.map(entry => [entry.id, entry]));
  for (const id of ["c229", "c230"]) assert.deepEqual([byId[id]!.status, byId[id]!.repeats], ["active", []], id);
  assert.equal(byId.c231!.words, words);
  assert.match(correctionResult(outcomes[1]!), /^Recorded c231: Every image and video fetch/);
});

test("a call with no notRepeatOf still records a repeat on the record its theme and rule match", () => {
  const book = ledger();
  const outcome = applyCorrection(book, parseCorrectionCall(media), crawlerVp, "2026-11-23T19:45:10.000Z");
  assert.equal(`${outcome.kind} ${outcome.entry.id} ${outcome.entry.status}`, "repeat c230 reopened");
  assert.match(correctionResult(outcome), /notRepeatOf "c230", which takes this repeat back and records a new rule\.$/);
});

test("a record filed after a merge removed the top record gets a new id, not the merged one's (c274 twice, 12-01)", () => {
  const book = ledger();
  const first = applyCorrection(book, parseCorrectionCall({ ...media, notRepeatOf: "c230" }), crawlerVp, "2026-12-01T20:21:47.000Z");
  assert.equal(`${first.kind} ${first.entry.id}`, "added c231");
  applyCorrection(book, parseCorrectionCall({ id: "c231", mergeInto: "c230", words }), crawlerVp, "2026-12-01T20:21:50.000Z");
  const next = applyCorrection(book, parseCorrectionCall({ ...media, words: "another rule", rule: "Some other rule about crawler egress.", notRepeatOf: "c230" }),
    crawlerVp, "2026-12-01T20:21:54.000Z");
  assert.equal(`${next.kind} ${next.entry.id}`, "added c232");
});
