import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FlaggedSlice } from "../../src/shared/chat-duties.ts";
import type { BoxBrowser } from "./box-browser.ts";

/**
 * The docs Send check of d1 ("Portal stays up"), folded into probes_down_now. From 10-29 to 11-28 every Send in the api.virev.ai Scalar docs
 * showed an empty response Body while the API answered JSON, because a Scalar update bundled two copies of @codemirror/state and the Body
 * pane threw "Unrecognized extension value in extension set" (auto-sns-agent 1bfe10f00 fixed it). d1 read the docs HTML markers only and read
 * up for 30 days; the owner found it (fable auditor, ~/work/fable-waste-look-261129/alerts.md row 4).
 * The check signs the box Chrome in to prod as test@konti.bot with a Clerk sign-in token, opens /dashboard/docs on GET
 * /v1/instagram/web_profile_info (the dashboard fills in the org's key and handle=instagram), presses Send and reads the Body pane. It
 * passes only on a Body that holds JSON and a page with no script error. One Send is one $0.0005 call on that house org. The box Chrome
 * is headful on Xvfb, because no agent browser runs headless (c177).
 * Replayed on 11-29 against two kept prod deployments opened signed out at /docs: b842a1876a (before the fix) gave HTTP 401, an empty Body
 * and the "multiple instances of @codemirror/state" error; 4ecc76d966 (after) gave the 401 JSON in the Body and no script error.
 */

export const DOCS_SEND_URL = "https://api.virev.ai/dashboard/docs#tag/instagram/GET/v1/instagram/web_profile_info";
/** Clerk's prod sign-in page: the ticket signs the browser in to the Clerk instance api.virev.ai shares. */
export const SIGN_IN_URL = "https://virev.ai/sign-in";
/** test@konti.bot on the prod Clerk instance, an admin of the house org Cosmetics brands. */
export const CHECK_USER = "user_3CH07ejSI1KhK0hYfzyznf6WTRB";
const OPERATION = "tag/instagram/GET/v1/instagram/web_profile_info";
// measured: on 12-04 at load 430 on 80 cores the section rendered 16-26 s after the docs load in 3 hand runs, and 2 d1 runs passed 30 s.
export const SECTION_WAIT_MS = 90_000;

/** What the browser saw: whether sign-in held, the Send's HTTP status, the Body pane text and the page's script errors. */
export interface DocsSendRead { signedIn: boolean; status?: number; body?: string; consoleErrors: string[]; pageErrors: string[]; error?: string; sessionId?: string }

/** A console error that is a failed resource load: the Send's own 4xx and the docs page's missing icons, which are no script error. */
const isResourceLoad = (text: string): boolean => text.startsWith("Failed to load resource");

/** The page's script errors: uncaught errors and console errors other than resource loads. */
export const scriptErrors = (read: DocsSendRead): string[] => [...read.pageErrors, ...read.consoleErrors.filter(text => !isResourceLoad(text))];

/**
 * What the docs Send adds to probes_down_now: 0 on a JSON Body and no script error, 1 with a docs_send item otherwise, and unmeasured with a
 * source_error item when the browser never reached the signed-in docs page, because then it measured nothing about the docs.
 */
export function docsSendVerdict(read: DocsSendRead | { error: string }, at: number): { down: number | "unmeasured"; flag?: FlaggedSlice } {
  if (!("signedIn" in read) || !read.signedIn) return { down: "unmeasured", flag: { at, kind: "source_error", excerpt: `docs Send: the box Chrome did not reach the signed-in prod docs: ${read.error ?? "no reason"}`.slice(0, 300) } };
  const errors = scriptErrors(read);
  const body = (read.body ?? "").trim();
  if (!read.error && body.startsWith("{") && !errors.length) return { down: 0 };
  const saw = read.error ? `stopped with ${read.error}` : `got HTTP ${read.status ?? "no answer"} and a Body of ${body.length} characters${body && !body.startsWith("{") ? " that is no JSON" : ""}`;
  return { down: 1, flag: { at, kind: "docs_send", excerpt: `docs_send: Send on GET /v1/instagram/web_profile_info in ${DOCS_SEND_URL} ${saw}` +
    `${errors.length ? `, with the script error ${errors[0]!.slice(0, 160)}` : ""}, so a customer who presses Send in the docs sees no answer.`.slice(0, 600) } };
}

/** Code for the box runner: sign in with the ticket, open the operation in the docs, press Send, read the Body pane and the errors. */
export function docsSendCode(ticket: string, docsUrl = DOCS_SEND_URL): string {
  return `
const read = { signedIn: false, consoleErrors: [], pageErrors: [] };
const p = await openTab();
try {
  await p.goto(${JSON.stringify(`${SIGN_IN_URL}?__clerk_ticket=${ticket}`)}, { waitUntil: "load", timeout: 60000 });
  await p.waitForFunction(() => window.Clerk && window.Clerk.loaded && window.Clerk.session, null, { timeout: 30000 });
  read.sessionId = await p.evaluate(() => window.Clerk.session.id);
  await p.goto(${JSON.stringify(docsUrl)}, { waitUntil: "load", timeout: 60000 });
  if (new URL(p.url()).pathname.includes("sign-in")) throw new Error("the sign-in did not hold: the docs went to " + p.url());
  read.signedIn = true;
  p.on("console", m => { if (m.type() === "error") read.consoleErrors.push(m.text().slice(0, 300)); });
  p.on("pageerror", e => read.pageErrors.push(String(e && e.message || e).slice(0, 300)));
  const section = p.locator(${JSON.stringify(`[id$="${OPERATION}"]`)}).first();
  await section.waitFor({ timeout: ${SECTION_WAIT_MS} });
  await section.getByRole("button", { name: /Test Request/ }).first().click();
  const answer = p.waitForResponse(r => r.url().includes("/v1/instagram/web_profile_info") && r.request().method() === "GET", { timeout: 60000 });
  await p.getByRole("button", { name: /^Send/ }).first().click();
  read.status = (await answer).status();
  const until = Date.now() + 10000;
  read.body = "";
  while (Date.now() < until) {
    read.body = await p.evaluate(() => { const pane = document.querySelector(".response-section-content-body .cm-content"); return pane ? pane.innerText : ""; });
    if (read.body.trim()) break;
    await sleep(500);
  }
  read.body = read.body.slice(0, 400);
} catch (e) { read.error = String(e && e.message || e).split("\\n")[0].slice(0, 200); }
try { await p.evaluate(() => window.Clerk && window.Clerk.signOut()); } catch {}
await p.close();
console.log(JSON.stringify(read));`;
}

const run = promisify(execFile);

/** The prod Clerk secret, decrypted from auto-sns-agent apps/vent/.env with dotenvx; never printed. */
async function clerkSecret(repo: string): Promise<string> {
  const { stdout } = await run(join(repo, "node_modules/.bin/dotenvx"), ["get", "CLERK_SECRET_KEY", "-f", ".env", "--strict"], { cwd: join(repo, "apps/vent") });
  const key = stdout.trim();
  if (!key.startsWith("sk_live_")) throw new Error("CLERK_SECRET_KEY in apps/vent/.env is missing or not the prod key");
  return key;
}

/** One Clerk sign-in token for CHECK_USER that expires in 5 minutes, and a function that revokes a session it opened. */
export async function clerkTicket(repo: string, send: typeof fetch = fetch): Promise<{ ticket: string; revoke: (sessionId: string) => Promise<void> }> {
  const secret = await clerkSecret(repo);
  const headers = { authorization: `Bearer ${secret}`, "content-type": "application/json" };
  const response = await send("https://api.clerk.com/v1/sign_in_tokens", { method: "POST", headers, body: JSON.stringify({ user_id: CHECK_USER, expires_in_seconds: 300 }) });
  const body = await response.json().catch(() => null) as { token?: string } | null;
  if (!response.ok || !body?.token) throw new Error(`Clerk sign_in_tokens answered HTTP ${response.status}`);
  return { ticket: body.token, revoke: async sessionId => { await send(`https://api.clerk.com/v1/sessions/${sessionId}/revoke`, { method: "POST", headers }).catch(() => undefined); } };
}

/** The whole check: mint the ticket, run the browser code, revoke the session the browser opened even after a signOut. */
export async function docsSend(repo: string, browser: Pick<BoxBrowser, "run">): Promise<DocsSendRead | { error: string }> {
  try {
    const { ticket, revoke } = await clerkTicket(repo);
    const out = await browser.run(docsSendCode(ticket), 170_000);
    const read = JSON.parse(out.trim().split("\n").at(-1)!) as DocsSendRead;
    if (read.sessionId) await revoke(read.sessionId);
    return read;
  } catch (error) {
    return { error: error instanceof Error ? error.message.split("\n")[0]!.slice(0, 200) : String(error) };
  }
}
