/**
 * `GET /api/agents/:id/prompt` on the fixture host: pi-host's builder in the checkout builds the prompt of each kind of the agent's threads
 * from the fixture's Prime agent dir, with the agent's brief, its role text and the skills the prompt lists.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/agent-prompt.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { builderStarts, forgetPrompts, promptBuilds } from "../../server/agent-prompt.ts";
import { flushSync } from "../../server/disk.ts";
import type { AgentPrompt, AgentPromptOutline } from "../../web/src/lib/api/types.ts";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start({ wordMs: 0 });
});
after(async () => {
  await s.close();
});

const prompt = (id: string) => s.get<AgentPrompt>(`/api/agents/${encodeURIComponent(id)}/prompt`);
/** A section's text, which the answer holds once in `texts` however many kinds share it. */
const textOf = (p: AgentPrompt, section: AgentPrompt["kinds"][number]["sections"][number] | undefined): string => p.texts[section!.text]!;

test("an agent's prompt has its main thread, comm thread and job kinds, each built by pi-host's code with its sections in order", async () => {
  const p = await prompt(agents.harness);
  assert.equal(p.agent, agents.harness);
  assert.equal(p.away, undefined);
  assert.ok(p.builtBy.length > 0);
  const kinds = p.kinds.map(k => k.kind);
  assert.equal(kinds[0], "work");
  assert.equal(kinds.at(-1), "job");
  const work = p.kinds[0]!;
  assert.equal(work.conversation, 1);
  assert.equal(work.sections[0]!.key, "preamble");
  assert.match(textOf(p, work.sections[0]), /^You are/);
  assert.equal(work.sections.at(-1)!.key, "instructions", "the role text comes last, as pi-durable renders it");
  assert.equal(work.sections.find(sec => sec.key === "harness")?.message, true, "a root's digest goes in as a message");
  const job = p.kinds.at(-1)!;
  assert.ok(job.conversation > 1);
  assert.equal(job.sections.some(sec => sec.key === "instructions"), false, "a job gets no role text");
  assert.equal(job.sections.find(sec => sec.key === "harness")?.message, undefined, "a job's digest is a section");
  assert.match(textOf(p, job.sections.find(sec => sec.key === "preamble")), /Recursive agent depth: 1/);
  for (const skill of p.skills) assert.ok(skill.name && skill.path.endsWith("SKILL.md"));
});

test("calls for one agent that overlap share one build, and an unknown agent is a 404", async () => {
  const [a, b] = await Promise.all([prompt(agents.harness), prompt(agents.harness)]);
  assert.equal(a.builtAt, b.builtAt);
  assert.equal((await s.send("GET", "/api/agents/ag_nobody/prompt")).status, 404);
});

test("an outline read builds again in the builder the first call started, and an AGENTS.md changed between reads reaches the whole answer", async () => {
  const first = await prompt(agents.harness);
  const starts = builderStarts;
  const outline = () => s.get<AgentPromptOutline>(`/api/agents/${encodeURIComponent(agents.harness)}/prompt/outline`);
  const rules = join(s.app.agents.record(agents.harness)!.home, "AGENTS.md");
  const text = existsSync(rules) ? readFileSync(rules, "utf8") : undefined;
  try {
    writeFileSync(rules, `${text ?? "# Rules\n"}\nThe prompt-tab-speed marker line.\n`);
    const built = promptBuilds;
    await outline();
    assert.equal(promptBuilds, built + 1, "the outline read builds");
    const second = await prompt(agents.harness);
    assert.equal(promptBuilds, built + 1, "the whole answer after it takes that build's texts and builds no more");
    assert.equal(builderStarts, starts, "the second call starts no new builder");
    assert.ok(second.builtAt > first.builtAt, "the second call builds again");
    const context = textOf(second, second.kinds[0]!.sections.find(sec => sec.key === "context"));
    assert.match(context, /The prompt-tab-speed marker line\./);
    await outline();
    const third = await prompt(agents.harness);
    assert.equal(builderStarts, starts, "the third call starts no new builder");
    assert.equal(third.builtAt, second.builtAt, "a build that made the same text answers with the time that text was first built");
  } finally {
    if (text === undefined) rmSync(rules);
    else writeFileSync(rules, text);
  }
});

test("a root job filed under an agent shows as one job, with no role text", async () => {
  const p = await prompt(ids.cutover);
  assert.deepEqual(p.kinds.map(k => [k.kind, k.conversation]), [["job", 1]]);
  assert.equal(p.kinds[0]!.sections.some(sec => sec.key === "instructions"), false);
});

test("a page that holds the newest answer gets 304 with no body", async () => {
  const path = `/api/agents/${encodeURIComponent(agents.harness)}/prompt`;
  const first = await fetch(s.base + path, { headers: { "accept-encoding": "br" } });
  const etag = first.headers.get("etag");
  assert.ok(etag, "the answer carries an ETag");
  await first.arrayBuffer();
  const again = await fetch(s.base + path, { headers: { "accept-encoding": "br", "if-none-match": etag } });
  assert.equal(again.status, 304);
  assert.equal((await again.arrayBuffer()).byteLength, 0);
});

test("the outline lists each section's key, source and size with no text, of the same build as the whole answer", async () => {
  const outline = await s.get<AgentPromptOutline>(`/api/agents/${encodeURIComponent(agents.harness)}/prompt/outline`);
  const whole = await prompt(agents.harness);
  assert.equal(outline.builtAt, whole.builtAt);
  assert.deepEqual(outline.kinds.map(k => k.sections.map(sec => [sec.key, sec.chars])), whole.kinds.map(k => k.sections.map(sec => [sec.key, textOf(whole, sec).length])));
  assert.equal(outline.kinds.some(k => k.sections.some(sec => "text" in sec)), false);
  assert.equal("texts" in outline, false);
  assert.deepEqual(outline.skills, whole.skills);
});

/**
 * The page keeps every prompt answer it read, in memory and in IndexedDB (web/src/lib/api/kept.svelte.ts), and the kinds of one agent
 * share most of their sections. Until 11-30 the answer carried each section's text under each kind: the 19 live agents' answers were
 * 11.0 MB, 5.0 MB of it second and third copies (~/work/p466-mac-memory/p466-fix-kept-answers/report.md). If this fails, a text went
 * back under each kind in server/agent-prompt.ts (`sharedTexts`) or a new field of the answer repeats one.
 */
test("the whole answer holds no text over 10 KB twice, with a 12 KB AGENTS.md that every kind's context carries", async () => {
  const rules = join(s.app.agents.record(agents.harness)!.home, "AGENTS.md");
  const before = existsSync(rules) ? readFileSync(rules, "utf8") : undefined;
  const marker = "The kinds share this line of the repo rules. ";
  try {
    writeFileSync(rules, `${before ?? "# Rules\n"}\n${marker.repeat(Math.ceil(12_000 / marker.length))}\n`);
    await s.get<AgentPromptOutline>(`/api/agents/${encodeURIComponent(agents.harness)}/prompt/outline`);
    const whole = await prompt(agents.harness);
    const carrying = whole.kinds.filter(kind => kind.sections.some(sec => textOf(whole, sec).includes(marker)));
    assert.ok(carrying.length >= 2, `${carrying.length} kinds carry the AGENTS.md, so the answer could repeat it`);
    const seen = new Map<string, string>();
    const repeats: string[] = [];
    const walk = (value: unknown, at: string): void => {
      if (typeof value === "string") {
        if (value.length <= 10_000) return;
        const first = seen.get(value);
        if (first) repeats.push(`${at} repeats ${first}, ${value.length} characters`);
        else seen.set(value, at);
      } else if (Array.isArray(value)) value.forEach((part, index) => walk(part, `${at}[${index}]`));
      else if (value && typeof value === "object") for (const [key, part] of Object.entries(value)) walk(part, `${at}.${key}`);
    };
    walk(whole, "answer");
    assert.ok(seen.size > 0, "the answer holds a text over 10 KB");
    assert.deepEqual(repeats, []);
  } finally {
    if (before === undefined) rmSync(rules);
    else writeFileSync(rules, before);
  }
});

test("after a restart an outline read answers at once from the stored answer, marked pending, and ?wait=1 brings the build it started", async () => {
  const path = `/api/agents/${encodeURIComponent(agents.harness)}/prompt/outline`;
  const built = await s.get<AgentPromptOutline>(path);
  flushSync();
  forgetPrompts();
  const asked = performance.now();
  const stored = await s.get<AgentPromptOutline>(path);
  const ms = performance.now() - asked;
  assert.equal(stored.pending, true);
  assert.equal(stored.builtAt, built.builtAt);
  assert.ok(ms < 1_000, `the stored answer came in ${Math.round(ms)} ms, while a new builder's first build takes about 3 s`);
  const whole = await prompt(agents.harness);
  assert.equal(whole.builtAt, built.builtAt, "the whole answer of the stored build comes with it");
  const fresh = await s.get<AgentPromptOutline>(`${path}?wait=1`);
  assert.equal(fresh.pending, undefined);
  assert.equal(fresh.builtAt, built.builtAt, "the same text keeps the time it was first built across the restart");
});

test("after a pi-host install the whole answer builds again instead of answering with the stored build of the old tree", async () => {
  const current = await prompt(agents.harness);
  s.app.store.saveCache(`prompt-${agents.harness}`, { ...current, builtBy: "/home/sieun/.local/share/pi-host/release-old", builtAt: 1 });
  forgetPrompts();
  const built = promptBuilds;
  const whole = await prompt(agents.harness);
  assert.equal(promptBuilds, built + 1, "the stored answer of another tree reads as none");
  assert.equal(whole.builtBy, current.builtBy);
  assert.ok(whole.builtAt > 1);
  const path = `/api/agents/${encodeURIComponent(agents.harness)}/prompt`;
  const first = await fetch(s.base + path);
  const etag = first.headers.get("etag");
  await first.arrayBuffer();
  const again = await fetch(s.base + path, { headers: { "if-none-match": etag! } });
  assert.equal(again.status, 304, "the answer of the current tree keeps its ETag");
  await again.arrayBuffer();
});
