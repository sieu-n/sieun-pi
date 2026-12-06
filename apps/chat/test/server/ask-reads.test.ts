/**
 * The definition of what each kind of ask must read (scripts/duties/ask-reads.md) and the helper that checks sessions against it
 * (scripts/duties/ask-reads.ts): the file parses, every name in it has a mark, the helper's table for a rule 13 of config/AGENTS.md is
 * the one that file holds, or the copy kept here while it holds none, and a mark counts only a call that made the read.
 */
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  agentsTable, callMatches, cutSkills, endedSkills, haystack, printedSkills, kindSystem, markOf, pageRows, parseDefinition, parseKind, staleRuleKeys, steered, unmarked, whenParts,
  REAL_SCREEN, type Call, type CallRow, type Definition, type Mark,
} from "../../scripts/duties/ask-reads.ts";

const DEFINITION_FILE = resolve(import.meta.dirname, "../../scripts/duties/ask-reads.md");
// A release's copy holds no config/AGENTS.md, and a run on it (scripts/spec-clean.mjs) names the checkout that does.
const AGENTS_FILE = resolve(process.env.SPEC_CLEAN_REPO ?? resolve(import.meta.dirname, "../../../.."), "config/AGENTS.md");
const live = parseDefinition(readFileSync(DEFINITION_FILE, "utf8"));

const SMALL = [
  "# What each kind of ask must read",
  "",
  "## ui_build: Build or change a screen",
  "",
  "He wants a screen made or changed.",
  "",
  "- \"make sign up screen consistent\" (#room p2, 11-28)",
  "- \"make it like prime-agent chat\" (#room p13, 11-29)",
  "",
  "Before the answer: the skill `virev-design`; the style page `/dev/design` in a browser; the real screen on `virev.ai` or `localhost:5174`; `open the screenshot file` of your own screen.",
  "Not firm yet: his earlier feedback with `search_messages`, or `the room's posts`.",
  "From c259.",
  "",
  "## past: A question about the past",
  "",
  "He asks what was done or said earlier.",
  "",
  "- \"when did we decide this\" (#room p3, 11-21)",
  "- \"hello?\" (#room p4, 11-22)",
  "",
  "Before the answer: a history read with `search_messages` or `search_history`, or of `the room's posts`.",
  "From c260.",
  "",
  "## change: Change something that is not a screen",
  "",
  "He wants code or config changed.",
  "",
  "- \"rename it\" (#room p5, 11-23)",
  "- \"move it\" (#room p6, 11-24)",
  "",
  "Not in rule 13 yet.",
  "",
  "## Marks",
  "",
  "- `open the screenshot file`: built in, an image in a tool result",
  "- `the room's posts`: posts.jsonl, /api/c/, tool:read_post",
  "- `a query, a log or an API call`: select , curl , journalctl",
  "",
].join("\n");
const small = parseDefinition(SMALL);

const call = (name: string, text: string, resultChars = 5000, images = 0): Call => ({ id: "c1", name, text, resultChars, images, ts: 1, entry: 1 });
const mark = (def: Definition, kind: string, token: string): Mark => {
  const found = def.kinds.find(one => one.key === kind)!;
  const part = [...found.parts, ...found.notFirmParts].find(one => one.tokens.includes(token))!;
  return markOf(def, part, token)!;
};
const ADDRESSES = ["/dev/design", "virev.ai", "localhost:5174"];

test("the definition file parses: each kind has a name, a paragraph and two posts, and each name in it has a mark", () => {
  assert.ok(live.kinds.length >= 10, `only ${live.kinds.length} kinds parsed from ${DEFINITION_FILE}`);
  for (const kind of live.kinds) {
    assert.ok(kind.name && kind.paragraph, `${kind.key} has no name or no paragraph`);
    assert.equal(kind.posts.length, 2, `${kind.key} has ${kind.posts.length} example posts, and the sort's prompt shows two`);
  }
  assert.deepEqual(unmarked(live), [], "a name with no mark: give it a line under ## Marks, or write a skill as \"the skill `name`\"");
  assert.deepEqual(staleRuleKeys(live), [], "KIND_RULES of ask-reads.ts names a kind the file no longer has");
  for (const kind of live.kinds) assert.ok(kindSystem(live).includes(`"${kind.key}": ${kind.name}.`), `the sort's prompt lacks ${kind.key}`);
});

/** The table rows under the rule 13 header of a text, each without its indent, or null when the text has no such header. */
function rule13Rows(text: string): string[] | null {
  const lines = text.split("\n").map(line => line.trim());
  const header = lines.indexOf("| His ask | Before the answer |");
  if (header < 0) return null;
  const end = lines.findIndex((line, at) => at > header && !line.startsWith("|"));
  return lines.slice(header, end < 0 ? lines.length : end);
}

const RULE_13 = [
  "13. Before your last answer to an ask of the owner, make the reads and calls below for its kind, in the thread that answers or in a job it starts.",
  "",
  "    | His ask | Before the answer |",
  "    |---|---|",
  "    | Something is broken | see it the way he sees it, so open the page in a browser or open the screenshot file he sent; measure our own side with a query, a log or an API call. |",
  "    | A question about the past | a history read with `search_messages` or `search_history`, or of the room's posts. |",
  "    | Is it working or done right now | a look made after his post, so open the page in a browser, run a query, a log or an API call, read the board with `chat_board`, or find what was reported with `search_messages`. |",
  "    | How much, or why is this number wrong | the measured number from a query, a log or an API call. |",
  "    | How is it set up, what is this, where is it | the real thing, so read the code or the config or run a query, a log or an API call. |",
  "    | Think, research, audit or propose | what exists and how much it is used, so read the code or the config, run a query, a log or an API call, or search the web. |",
  "    | Write or fix a page | the page written by a job of its own. |",
  "    | A rule, a correction or a complaint | the rule written down with `correction_add` or in the skill or AGENTS.md that holds the rule. |",
  "",
  "14. The next rule.",
].join("\n");

test("the helper's table is rule 13 of config/AGENTS.md row for row, or the kept copy of the rule while AGENTS.md has no such table", () => {
  const table = agentsTable(live);
  const landed = existsSync(AGENTS_FILE) ? rule13Rows(readFileSync(AGENTS_FILE, "utf8")) : null;
  if (landed) {
    assert.deepEqual(landed, table, "config/AGENTS.md rule 13 and scripts/duties/ask-reads.md differ; print the table with `node --import tsx scripts/duties/ask-reads.ts --agents-table` and paste it under the rule");
    return;
  }
  assert.deepEqual(table, rule13Rows(RULE_13), "scripts/duties/ask-reads.md changed the table for rule 13; change RULE_13 in this test to the new `--agents-table` output");
});

test("a heading that is no `key: Name` is no kind: its backticked text is not checked, and the right-number section gives its bullets", () => {
  const more = SMALL.replace("## Marks", [
    "## Where the right number lives",
    "",
    "A read that happens can still read the wrong place.",
    "",
    "- The number of agents is the length of the list `curl -s http://127.0.0.1:5184/api/agents` returns.",
    "- Whether a box is online is in `relay.state`.",
    "",
    "## Notes: with a colon",
    "",
    "Before the answer: `nothing to check`.",
    "",
    "## Marks",
  ].join("\n"));
  const def = parseDefinition(more);
  assert.deepEqual(def.kinds.map(kind => kind.key), ["ui_build", "past", "change"]);
  assert.deepEqual(unmarked(def), []);
  assert.deepEqual(def.rightSources, ["The number of agents is the length of the list `curl -s http://127.0.0.1:5184/api/agents` returns.", "Whether a box is online is in `relay.state`."]);
  assert.deepEqual(pageRows(def).rightSources, def.rightSources);
  assert.deepEqual(pageRows(def).rows.map(row => (row as { key: string }).key), ["ui_build", "past", "change"]);
  assert.equal(live.rightSources.length, 2, "scripts/duties/ask-reads.md has two bullets under `## Where the right number lives`, and the wiki page shows both");
});

test("a part's names are alternatives, parts split on the semicolon only, and a name is a skill, an address, a tool or a Marks line", () => {
  const build = small.kinds[0]!;
  assert.deepEqual(build.parts.map(part => part.tokens), [["virev-design"], ["/dev/design"], ["virev.ai", "localhost:5174"], ["open the screenshot file"]]);
  assert.deepEqual(build.notFirmParts.map(part => part.tokens), [["search_messages", "the room's posts"]]);
  assert.deepEqual(mark(small, "ui_build", "virev-design"), { how: "skill", skill: "virev-design" });
  assert.deepEqual(mark(small, "ui_build", "localhost:5174"), { how: "address", text: "localhost:5174" });
  assert.deepEqual(mark(small, "ui_build", "open the screenshot file"), { how: "image" });
  assert.deepEqual(mark(small, "past", "search_history"), { how: "tool", tool: "search_history" });
  assert.deepEqual(mark(small, "past", "the room's posts"), { how: "words", words: ["posts.jsonl", "/api/c/", "tool:read_post"] });
  assert.deepEqual(small.marks.get("a query, a log or an API call"), ["select ", "curl ", "journalctl"], "a mark name holds commas, and a word keeps its trailing space");
  const loose = parseDefinition(SMALL.replace("`search_history`", "`history`"));
  assert.deepEqual(unmarked(loose), ["past: `history`"]);
});

test("a Marks word joined with \" & \" counts only when one call holds every part: a rule written into a skill, not a skill read", () => {
  const live = parseDefinition(readFileSync(DEFINITION_FILE, "utf8"));
  const written = mark(live, "rule", "the skill or AGENTS.md that holds the rule");
  const edit = "path='.agents/skills/workflows/virev-design/SKILL.md'\nawait edit(path=path, old_str=old, new_str=new)";
  assert.ok(callMatches(written, call("ipython", edit)), "#1128-api-portal-v2-dev p355: API portal's job wrote his rule into virev-design");
  assert.ok(callMatches(written, call("bash", "node scripts/repo/agent/commit.mjs -m 'docs(virev-design): rule' .agents/skills/workflows/virev-design/SKILL.md")));
  assert.ok(callMatches(written, call("edit", "{\"path\":\"/home/sieun/src/sieun-pi/skills/sw-factory/SKILL.md\",\"edits\":[]}")));
  assert.ok(!callMatches(written, call("ipython", "print(open('.agents/skills/workflows/virev-design/SKILL.md').read())")), "a read of the skill writes no rule");
  assert.ok(!callMatches(written, call("ipython", "await edit(path='apps/web/src/routes/+page.svelte', old_str=a, new_str=b)")), "an edit outside a skill writes no rule");
  assert.ok(callMatches(mark(live, "rule", "correction_add"), call("correction_add", "{}")));
});

test("the table for rule 13 leaves out skills and kinds not in the rule, and prints a Marks name as plain words", () => {
  assert.deepEqual(agentsTable(small), [
    "| His ask | Before the answer |",
    "|---|---|",
    "| Build or change a screen | the style page `/dev/design` in a browser; the real screen on `virev.ai` or `localhost:5174`; open the screenshot file of your own screen. |",
    "| A question about the past | a history read with `search_messages` or `search_history`, or of the room's posts. |",
  ]);
});

test("a skill read counts only when the call reads the skill's files and gets its text back", () => {
  const skill = mark(small, "ui_build", "virev-design");
  assert.ok(callMatches(skill, call("ipython", "print(open('/repo/.agents/skills/workflows/virev-design/SKILL.md').read())", 8090)));
  assert.ok(callMatches(skill, call("bash", "node scripts/read-skill.mjs workflows/virev-design", 8090)));
  assert.ok(callMatches(skill, call("read", "{\"path\":\"/repo/.agents/skills/workflows/virev-design/references/portal.md\"}", 4200)));
  assert.ok(!callMatches(skill, call("bash", "node scripts/read-skill.mjs workflows/virev-design", 212)), "a read-skill run that returned an error line is no read");
  assert.ok(!callMatches(skill, call("bash", "node scripts/read-skill.mjs workflows/virev-design-old", 8090)), "another skill whose name starts the same is no read");
  assert.ok(!callMatches(skill, call("ipython", "h = await rlm.spawn('''Read .agents/skills/workflows/virev-design/SKILL.md first.''', name='builder')", 8090)), "a brief that names the skill hands the read on");
  assert.ok(!callMatches(skill, call("ipython", "print('virev-design is the skill to read')", 8090)), "the skill's name alone is no read");
  assert.ok(!callMatches(skill, call("ipython", "print(open('/repo/.agents/skills/old-virev-design/SKILL.md').read())", 8090)), "a skill whose name ends the same is no read");
  const both = "await agent_message.send('read virev-design/SKILL.md', receiver_role='child', receiver_name='w')\nprint(open('/repo/.agents/skills/workflows/virev-design/SKILL.md').read())";
  assert.ok(callMatches(skill, call("ipython", both, 8090)), "a cell that sends a message and reads the skill itself made the read");
});

test("a general skill read-skill.mjs printed after the repo skill counts as read, and its name in the command alone does not (p548, 12-03)", () => {
  const general = mark(live, "ui_build", "frontend-design");
  const guidance = mark(live, "ui_build", "modern-web-guidance");
  const result = "# Virev design\n...\n\n--- read-skill also prints ~/.prime/agent/skills/frontend-design/SKILL.md, the general skill this one names; this repo's skill wins where they differ ---\n\n# Frontend design\n";
  assert.deepEqual(printedSkills(result), ["frontend-design"]);
  assert.deepEqual(printedSkills("cat ~/.prime/agent/skills/frontend-design/SKILL.md\n--- read-skill also prints"), [], "a path with no line of read-skill's own is no print");
  const loop = "for s in workflows/virev-design workflows/virev-design/references/components.md; do node scripts/skills/read-skill.mjs $s; done";
  assert.ok(callMatches(general, { ...call("bash", loop, 17656), printed: printedSkills(result) }), "the loop's output held frontend-design whole");
  assert.ok(!callMatches(general, call("bash", loop, 17656)), "a read of virev-design before read-skill.mjs printed frontend-design reads only virev-design");
  assert.ok(!callMatches(guidance, { ...call("bash", loop, 17656), printed: printedSkills(result) }), "frontend-design printed is no read of modern-web-guidance");
  assert.ok(!callMatches(general, { ...call("bash", loop, 212), printed: ["frontend-design"] }), "a short result is no read");
});

test("a shell loop over skill names that runs read-skill.mjs on each reads every skill in its list (#1128 p187, 12-01)", () => {
  const skill = mark(small, "ui_build", "virev-design");
  assert.ok(callMatches(skill, call("ipython", "r = await bash('for s in workflows/virev-design stack/sveltekit; do node scripts/skills/read-skill.mjs $s; done')", 30881)));
  assert.ok(callMatches(skill, call("bash", "for s in stack/sveltekit 'workflows/virev-design'; do node scripts/skills/read-skill.mjs \"$s\"; done", 30881)));
  assert.ok(!callMatches(skill, call("bash", "for s in workflows/virev-design-old stack/sveltekit; do node scripts/skills/read-skill.mjs $s; done", 30881)), "another skill whose name starts the same is no read");
  assert.ok(!callMatches(skill, call("bash", "for s in workflows/virev-design; do echo $s; done", 30881)), "a loop that never runs read-skill.mjs is no read");
  assert.ok(!callMatches(skill, call("bash", "for s in workflows/virev-design; do node scripts/skills/read-skill.mjs $s; done", 212)), "a run that returned an error line is no read");
});

test("a job the work turn steered with the ask's message id belongs to the ask, and a steer without it does not (#1128 p196, 12-01)", () => {
  const ask = { room: "ch_f7d79163", roomName: "#1128-api-portal-v2-dev", post: { id: "p196" } };
  const steer = (text: string, ts = 1): Call => ({ ...call("ipython", text), ts });
  const send = (body: string, name: string, role = "child") => `a = await agent_message.send("""${body}""", receiver_role="${role}", receiver_name="${name}", mode="steer")`;
  assert.deepEqual(steered([steer(send("Owner p196 (mx4hahhe): dropdown", "billing tiles clickable"))], ask, "mx4hahhe", Infinity), ["billing tiles clickable"]);
  assert.deepEqual(steered([steer(`add_ = 'his p196 in #1128-api-portal-v2-dev'\n${send("x", "inventory")}`)], ask, undefined, Infinity), ["inventory"], "the post and the room named outside the send's text");
  assert.deepEqual(steered([steer(send("Owner p197 (mx4hzzzz)", "billing tiles clickable"))], ask, "mx4hahhe", Infinity), [], "a steer for another post");
  assert.deepEqual(steered([steer(send("mx4hahhe", "4f9dad47", "sibling"))], ask, "mx4hahhe", Infinity), [], "a message to a sibling is no job");
  assert.deepEqual(steered([steer(send("mx4hahhe", "late job"), 10)], ask, "mx4hahhe", 5), [], "a steer after the answer's last edit");
});

test("an address counts in a call that opens it, and never inside a job brief, a message or a post", () => {
  const style = mark(small, "ui_build", "/dev/design");
  const screen = mark(small, "ui_build", "virev.ai");
  const open = call("ipython", "tab = await aside_browser.open('https://staging.virev.ai/dev/design')");
  assert.ok(callMatches(style, open, ADDRESSES));
  assert.ok(!callMatches(screen, open, ADDRESSES), "the style page's URL is no real screen on virev.ai");
  assert.ok(callMatches(screen, call("ipython", "tab = await aside_browser.open('https://virev.ai/search')"), ADDRESSES));
  const brief = "h = await rlm.spawn('''Build the keys page.\nOpen https://staging.virev.ai/dev/design first.''', name='keys-page')";
  assert.ok(!callMatches(style, call("ipython", brief), ADDRESSES), "a /dev/design URL in an rlm.spawn brief is a hand-over");
  assert.ok(!callMatches(style, call("ipython", "await agent_message.send('see https://staging.virev.ai/dev/design', receiver_role='parent')"), ADDRESSES));
  assert.ok(!callMatches(style, call("tell_owner", "{\"text\":\"I compared it with /dev/design\"}"), ADDRESSES));
  assert.ok(callMatches(mark(small, "ui_build", "localhost:5174"), call("bash", "curl -s http://localhost:5174/search | head"), ADDRESSES));
});

test("a port alone counts where a page is opened: a path that is no API path, or a base URL in a call that drives a browser", () => {
  const client = parseDefinition(SMALL
    .replace("the real screen on `virev.ai` or `localhost:5174`", "the real screen on `virev.ai`, or for the client on `:5184`")
    .replace("the style page `/dev/design` in a browser", "the style page `/dev/design`, or for the client its `#/ui` page")
    .replace("- `the room's posts`", "- `open the page in a browser`: aside_browser, goto(\n- `the room's posts`"));
  const port = mark(client, "ui_build", ":5184");
  const all = ["/dev/design", "#/ui", "virev.ai"];
  assert.deepEqual(port, { how: "port", text: ":5184", browser: ["aside_browser", "goto("] });
  assert.ok(callMatches(port, call("ipython", "tab = await aside_browser.open('http://127.0.0.1:5184/#/c/ch_1')"), all));
  assert.ok(callMatches(port, call("bash", "curl -s http://127.0.0.1:5184/wiki/ | head"), all), "an HTTP get of a page counts");
  assert.ok(callMatches(port, call("bash", "node walk.mjs  # BASE = 'http://127.0.0.1:5184'; await page.goto(BASE + '/#/c/ch_1')"), all), "a base URL counts in a call that drives a browser");
  assert.ok(!callMatches(port, call("bash", "curl -s http://127.0.0.1:5184/api/agents | head"), all), "every job calls the API, which is no page");
  assert.ok(!callMatches(port, call("ipython", "BASE = 'http://127.0.0.1:5184'\nr = requests.get(f'{BASE}/api/hosts').json()"), all), "a base URL in a call with no browser is no page");
  assert.ok(!callMatches(port, call("bash", "curl -s http://127.0.0.1:51840/health"), all), "another port that starts the same is not this one");
  assert.ok(!callMatches(port, call("ipython", "await agent_message.send('open http://127.0.0.1:5184/#/c/ch_1', receiver_role='parent')"), all));
  const ui = call("ipython", "tab = await aside_browser.open('http://127.0.0.1:5184/#/ui')");
  assert.ok(callMatches(mark(client, "ui_build", "#/ui"), ui, all));
  assert.ok(!callMatches(port, ui, all), "the client's style page is no real screen of the client");
});

test("a kind with only a `Not firm yet` line has parts to show and no firm read, and no row in the table for rule 13", () => {
  const def = parseDefinition(SMALL.replace("Before the answer: a history read with", "Not firm yet: a history read with"));
  const past = def.kinds.find(kind => kind.key === "past")!;
  assert.deepEqual([past.parts.length, past.notFirmParts.length, past.before], [0, 1, null]);
  assert.deepEqual(unmarked(def), []);
  assert.ok(!agentsTable(def).some(line => line.includes(past.name)));
});

test("an image in a tool result counts as an opened screenshot, and a call with none does not", () => {
  const shot = mark(small, "ui_build", "open the screenshot file");
  assert.ok(callMatches(shot, call("attach_image", "{\"path\":\"/tmp/keys.png\"}", 0, 1)));
  assert.ok(callMatches(shot, call("read", "{\"path\":\"/home/u/.pi/agent/chat/uploads/ab12.png\"}", 0, 1)));
  assert.ok(!callMatches(shot, call("ipython", "await attach_image('/tmp/missing.png')", 96, 0)), "an attach_image call that returned no image opened nothing");
  assert.ok(!callMatches(shot, call("ipython", "await agent_message.send('his screenshot is at /tmp/keys.png', receiver_role='child')", 40, 0)));
});

test("a Marks line matches its words in the call's tool and code, `tool:` matches a tool name, and words in a sent text do not count", () => {
  const posts = mark(small, "past", "the room's posts");
  assert.ok(callMatches(posts, call("bash", "tail -n 40 ~/.pi/agent/chat/rooms/ch_1/posts.jsonl")));
  assert.ok(callMatches(posts, call("read_post", "{\"room\":\"ch_1\",\"post\":\"p3\"}")));
  assert.ok(callMatches(posts, call("ipython", "r = requests.get('http://127.0.0.1:5184/api/c/ch_1/posts').json()")));
  assert.ok(!callMatches(posts, call("ipython", "await agent_message.send('read /api/c/ch_1 before you answer', receiver_role='child', receiver_name='w')")));
  assert.ok(!callMatches(posts, call("send_message", "{\"text\":\"the posts.jsonl file holds it\"}")));
  assert.ok(callMatches(mark(small, "past", "search_messages"), call("search_messages", "{\"query\":\"decide\"}")));
  assert.ok(!callMatches(mark(small, "past", "search_messages"), call("ipython", "print('search_messages')")), "a tool name in code is no call of the tool");
});

test("a model reply gives one kind of the definition, and a second only when it names another kind", () => {
  const keys = ["ui_build", "past", "none"];
  assert.deepEqual(parseKind("{\"kind\": \"past\", \"second\": null, \"reason\": \"asks when\"}", keys), { kind: "past", why: "asks when" });
  assert.deepEqual(parseKind("```json\n{\"kind\":\"ui_build\",\"second\":\"past\",\"reason\":\"both\"}\n```", keys), { kind: "ui_build", second: "past", why: "both" });
  assert.deepEqual(parseKind("{\"kind\":\"past\",\"second\":\"past\",\"reason\":\"\"}", keys), { kind: "past", why: "" });
  assert.equal(parseKind("{\"kind\":\"setup\"}", keys), null);
  assert.equal(parseKind("past", keys), null);
});

test("a job ran the real-screen call when a shell call holds it, and a brief or a message that names it is no run (p504)", () => {
  assert.ok(haystack(call("ipython", "r = await bash('cd ~/Documents/Github/auto-sns-agent && node scripts/skills/real-screen.mjs list')")).includes(REAL_SCREEN));
  assert.ok(!haystack(call("ipython", "h = await rlm.spawn('''Run node scripts/skills/real-screen.mjs list first.''', name='builder')")).includes(REAL_SCREEN));
  assert.ok(!haystack(call("tell_owner", "I ran real-screen.mjs for the list page.")).includes(REAL_SCREEN));
});

test("a wiki page write in any kind of ask needs the wiki skill read first, in the thread or job that wrote it (c283)", () => {
  const doc = live.kinds.find(kind => kind.key === "doc")!;
  assert.ok(doc.parts.some(part => part.tokens.includes("wiki")), "the wiki skill is a firm read of a doc ask");
  const when = live.whens.find(one => one.trigger.tokens.includes("a wiki page write"));
  assert.ok(when, "ask-reads.md has a section with the line When: `a wiki page write`");
  assert.deepEqual(when.parts.map(part => part.tokens), [["wiki", "the core wiki rule in a tool result"]]);
  assert.ok(!live.kinds.some(kind => kind.name === when.name), "a When section is no kind");
  assert.deepEqual(pageRows(live).whens, [{ name: when.name, when: "`a wiki page write`", before: "the skill `wiki`, or `the core wiki rule in a tool result`", from: when.from }]);

  const write = markOf(live, when.trigger, "a wiki page write")!;
  for (const text of [
    "wiki.write('report.html', html)",
    "r = wiki.publish('apps/api-portal/index.html', html)",
    "wiki.edit('plan.html', [(old, new)])",
    "curl -s -X PUT --data-binary @page.html http://127.0.0.1:5184/wiki/apps/x/index.html",
    "requests.post('http://127.0.0.1:5184/wiki/api/agent/page', json=body)",
  ]) assert.ok(callMatches(write, call("ipython", text)), text);
  for (const text of [
    "print(wiki.read('apps/x/index.html'))",
    "curl -s http://127.0.0.1:5184/wiki/apps/x/index.html",
    "h = await rlm.spawn('''Write the page with wiki.publish('apps/x/index.html', html).''', name='writer')",
  ]) assert.ok(!callMatches(write, call("ipython", text)), text);

  const row = (who: string, entry: number, text: string, resultChars = 5000): CallRow => ({ call: { ...call("ipython", text, resultChars), entry }, kind: who.endsWith(":1") ? "work" : "job", who });
  const read = "print(open('/home/sieun/.prime/agent/skills/wiki/SKILL.md').read())";
  assert.deepEqual(whenParts(live, [row("t:2", 5, "print(1)")]), [], "an ask with no page write gets no part");
  const [first] = whenParts(live, [row("t:2", 3, read, 10405), row("t:2", 5, "wiki.write('a.html', h)")]);
  assert.equal(first!.firm, true);
  assert.equal(first!.done, true);
  assert.deepEqual(first!.writers, [{ who: "t:2", kind: "job", read: true }]);
  const late = whenParts(live, [row("t:2", 5, "wiki.write('a.html', h)"), row("t:2", 7, read, 10405)])[0]!;
  assert.equal(late.done, false, "a read after the first page write is no read first");
  const parent = whenParts(live, [row("t:1", 2, read, 10405), row("t:3", 9, "wiki.publish('apps/x/index.html', h)")])[0]!;
  assert.deepEqual([parent.done, parent.writers], [false, [{ who: "t:3", kind: "job", read: false }]], "the work thread's read does not count for a job that writes");
  const same = whenParts(live, [row("t:2", 5, read, 10405), row("t:2", 5, "wiki.write('a.html', h)")])[0]!;
  assert.equal(same.done, false, "calls of one message run side by side");

  const rule = "The core wiki (apps/, domains/, projects/, experiments/) holds only";
  assert.deepEqual(markOf(live, when.parts[0]!, "the core wiki rule in a tool result"), { how: "shows", text: rule });
  const shown = (who: string, entry: number, text: string): CallRow => ({ ...row(who, entry, text, 400), call: { ...row(who, entry, text, 400).call, shows: [rule] } });
  assert.equal(whenParts(live, [shown("t:2", 3, "help(wiki)"), row("t:2", 5, "wiki.publish('apps/x/index.html', h)")])[0]!.done, true, "the module's docstring showed the rule before the write");
  assert.equal(whenParts(live, [shown("t:2", 5, "wiki.publish('apps/x/index.html', h)")])[0]!.done, false, "the rule the first write prints does not count for that write");
  assert.equal(whenParts(live, [shown("t:1", 3, "help(wiki)"), row("t:2", 5, "wiki.write('a.html', h)")])[0]!.done, false, "the rule in another conversation's result did not reach the writer");
  assert.equal(whenParts(live, [row("t:2", 3, "help(wiki)", 400), row("t:2", 5, "wiki.write('a.html', h)")])[0]!.done, false, "a docstring that lacks the rule is no read");
});

test("a read-skill read counts only when the call's result holds its end line, and a cut read misses its general skill too (12-06)", () => {
  const skill = mark(live, "ui_build", "virev-design");
  const general = mark(live, "ui_build", "frontend-design");
  const path = ".agents/skills/workflows/virev-design/SKILL.md";
  const head = `[read-skill] 2 skills, 17,520 characters and 152 lines: ${path} (8,022 characters), then ~/.prime/agent/skills/frontend-design/SKILL.md from line 140, up to the line "[read-skill] end of ${path}". Print all of it; a slice such as output[:9000], a file you never open or /dev/null leaves its rules unread.`;
  const body = "---\nname: virev-design\n...\n\n--- read-skill also prints ~/.prime/agent/skills/frontend-design/SKILL.md, the general skill this one names; this repo's skill wins where they differ ---\n\n# Frontend design\n";
  const whole = `${head}\n${body}[read-skill] end of ${path}, all 17,520 characters.\n`;
  const sliced = `${head}\n${body}`;
  const run = "r = await bash('node scripts/skills/read-skill.mjs workflows/virev-design'); print(r.output)";
  assert.deepEqual(cutSkills(whole), []);
  assert.deepEqual(cutSkills(sliced), ["virev-design", "frontend-design"]);
  const withResult = (result: string): Call => ({ ...call("ipython", run, result.length + 9000), printed: printedSkills(result), cut: cutSkills(result) });
  assert.ok(callMatches(skill, withResult(whole)) && callMatches(general, withResult(whole)), "a read shown to its end line is a read of both skills");
  assert.ok(!callMatches(skill, withResult(sliced)) && !callMatches(general, withResult(sliced)), "a read cut before its end line reads neither");
  assert.ok(callMatches(skill, call("bash", "node scripts/skills/read-skill.mjs workflows/virev-design", 17656)), "a result from before the head line keeps the old count");
});

test("a general skill read by its own read-skill call counts by its end line, and the repo skill read that names its command does not (12-06)", () => {
  const general = mark(live, "ui_build", "frontend-design");
  const skill = mark(live, "ui_build", "virev-design");
  const repoPath = ".agents/skills/workflows/virev-design/SKILL.md";
  const repoRead = `[read-skill] ${repoPath}: 11,294 characters and 120 lines, up to the line "[read-skill] end of ${repoPath}". Print all of it.\n---\nname: virev-design\n${"rule line\n".repeat(200)}[read-skill] General skill frontend-design, not printed here: run node scripts/skills/read-skill.mjs frontend-design (9,363 characters) once before you plan the layout, the emphasis and the copy.\n[read-skill] end of ${repoPath}, all 11,294 characters.\n`;
  const genPath = "~/.prime/agent/skills/frontend-design/SKILL.md";
  const genRead = `[read-skill] ${genPath}: 9,363 characters and 72 lines, up to the line "[read-skill] end of ${genPath}". Print all of it.\n# Frontend Design\n${"design line\n".repeat(200)}[read-skill] end of ${genPath}, all 9,363 characters.\n`;
  const withResult = (code: string, result: string): Call => ({ ...call("ipython", code, result.length), printed: printedSkills(result), cut: cutSkills(result), ended: endedSkills(result) });
  assert.deepEqual(endedSkills(repoRead), ["virev-design"]);
  assert.deepEqual(endedSkills(genRead), ["frontend-design"]);
  const repoCall = withResult("r = await bash('node scripts/skills/read-skill.mjs workflows/virev-design'); print(r.output)", repoRead);
  assert.ok(callMatches(skill, repoCall), "the repo skill read counts for virev-design");
  assert.ok(!callMatches(general, repoCall), "a read that names the general skill's command is no read of it");
  const byVariable = withResult("for s in GENERAL:\n    r = await bash(f'node scripts/skills/read-skill.mjs {s}'); print(r.output)", genRead);
  assert.ok(callMatches(general, byVariable), "the general skill's own read counts by its end line, also through a variable");
  const sliced = withResult("r = await bash('node scripts/skills/read-skill.mjs frontend-design'); print(r.output[:5000])", genRead.slice(0, 2000));
  assert.ok(!callMatches(general, sliced), "a general read cut before its end line does not count");
});
