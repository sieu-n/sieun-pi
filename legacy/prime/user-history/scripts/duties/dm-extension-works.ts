/**
 * Duty helper: DM extension works, of the chrome extension agent (owner, 10-28: "실제 왔다갔다 conversation render되는지 잘 확인해 -
 * streamline it, make it reliable, publish it to chrome webstore." and "also 동일 클라이언트 부계정 usecase도 돼야됨"; 10-30: "ㅇㅇ. 계속
 * 일 똑바로 하는지 관찰하고"; 11-03, #dev-chrome-extension p10: "버튼을 눌러야지 specific org하고 linking 되게 해."). No model call.
 * It walks the extension the way he would by hand, with real test DMs between the crawler's own Instagram accounts through GeoNode, first
 * on production and then on staging, and prints four lights:
 * 1. store build on virev.ai: the Chrome Web Store's current CRX, loaded under the store id, pairs from a signed-in tab with no click,
 *    a Link press joins account A, A's DM from Connections settles sent, and B's DM lands in A's Inbox thread and shows on the Inbox
 *    page. The value is how many of these four parts held, read from the rig's evidence.json, which it fills from prod rows.
 * 2. second Instagram account in the same Chrome: B is found after the Chrome switches to it, a Link press joins it, B's DM settles
 *    sent from B, A's DM lands in B's own thread, and A stays in front. The value is how many of these five parts held.
 * 3. today's build on staging: the dev zip of the auto-sns-agent checkout, in a fresh staging world, pairs with no click, lists the
 *    account and links it on a Link press, a DM from Connections settles sent, the replier's answer goes out in proxy mode from its
 *    saved session with its Chrome closed (10-28: "add save session token and send from resi proxy mode"), and it lands in the same
 *    Inbox thread. The value is how many of these five parts held.
 * 4. prod DMs that failed, 24 h: every org's extension DMs that settled failed, delivery_unknown or send_restricted, out of the
 *    extension DMs queued or tried in those 24 h, read from prod searchDmMessages.
 * Lights 1 to 3 are green only when every part held, and light 4 only at 0. A light whose walk or read did not run is amber "not
 * measured". A walk that Instagram or a test account's exit stopped stays red and names that stop in its value, so the run's job swaps
 * the account through Crawler guy instead of debugging the extension. dm-store-prod.ts (lights 1, 2 and 4) and dm-extension.ts (light 3) say how each part is read and which accounts each uses.
 * The output keeps each half's parts, slices and counts under `prod` and `staging` for the duty's job, and the rigs' logs, evidence and
 * screenshots are in auto-sns-agent .cache/duties/dm-store-prod/latest and .cache/duties/dm-extension/latest.
 * The duty's definition is dm-extension-works.duty.json beside this file: its name, text, schedule and helper line. This sets the live duty to it:
 *   curl -sS -H 'content-type: application/json' -d "{\"action\":\"set\",\"duty\":$(cat scripts/duties/dm-extension-works.duty.json)}" http://127.0.0.1:5184/api/agents/ag_chrome-extension/duties
 * Usage, from sieun-pi legacy/prime/user-history: OUTPUT_FILE=<file> node --import tsx scripts/duties/dm-extension-works.ts [--only prod|staging]
 * With --only, the run walks that half alone and the other half's lights read "not measured".
 */
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { BUDGET_MS, measure as measureStaging, report as stagingReport, stagingLight } from "./dm-extension.ts";
import { measure as measureProd, prodLights, report as prodReport } from "./dm-store-prod.ts";

const output = process.env.OUTPUT_FILE;
const { only } = parseArgs({ options: { only: { type: "string" } } }).values;
if (!output || (only !== undefined && only !== "prod" && only !== "staging")) {
  process.stderr.write("dm-extension-works: OUTPUT_FILE=<file> node --import tsx scripts/duties/dm-extension-works.ts [--only prod|staging]\n");
  process.exit(2);
}
const prod = only === "staging" ? undefined : await measureProd(Date.now());
const staging = only === "prod" ? undefined : await measureStaging(Date.now(), BUDGET_MS);
const [store, second, failed] = prodLights(prod);
const lights = [store, second, stagingLight(staging), failed];
await writeFile(output, JSON.stringify({ lights, ...(prod ? { prod: prodReport(prod) } : {}), ...(staging ? { staging: stagingReport(staging) } : {}) }, null, 2) + "\n");
process.stdout.write(`${lights.map(one => `${one.color} ${one.label}: ${one.value}`).join("\n")}\n`);
