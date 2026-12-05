/**
 * A part of ask-reads.md that starts "for a markup change" is owed only by a pair whose sessions changed markup (p548, 12-05). The job of
 * #1128 p379 (6fad56ba conversation 311527) wrote three .svelte files with script lines and bare wrappers only, and the designer drew the
 * close button, so the two design skills counted against the wrong pair.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { changesMarkup, parseDefinition, type Call } from "../../scripts/duties/ask-reads.ts";

const live = parseDefinition(readFileSync(resolve(import.meta.dirname, "../../scripts/duties/ask-reads.md"), "utf8"));
const call = (name: string, text: string): Call => ({ id: "c1", name, text, resultChars: 100, images: 0, ts: 1, entry: 1 });
const write = (path: string, content: string): Call => call("write", JSON.stringify({ path, content }));

// Entry 312470 of job 311527, cut: a new provider with only a script and a render, a script edit of PortalGate, and a layout edit that
// wraps the page in bare components.
const P379 = [
  "base=SW+'/apps/api-portal/src/'",
  "open(base+'lib/onboarding/IntroCloseProvider.svelte','w').write(\"\"\"<script lang=\"ts\">",
  "\timport type { Snippet } from 'svelte';",
  "\tlet { children }: { children: Snippet } = $props();",
  "\tprovidePortalIntroClose();",
  "</script>",
  "",
  "{@render children()}",
  "\"\"\")",
  "p=base+'lib/components/PortalGate.svelte'",
  "s=open(p).read()",
  "s=s.replace(\"\"\"\tconst slot = $derived(portalSlot(convexAuth.status));\"\"\",\"\"\"\tconst intros = usePortalIntroClose();",
  "\tconst slot = $derived(status === 'page' && intros && !intros.loaded ? 'loading' : status);\"\"\")",
  "open(p,'w').write(s)",
  "p=base+'routes/(portal)/+layout.svelte'",
  "s=open(p).read()",
  "s=s.replace(\"\"\"{#snippet avatar(size: number)}\"\"\",\"\"\"{#snippet content()}",
  "\t{#if isPlayground}",
  "\t\t{@render children()}",
  "\t{:else}",
  "\t\t<PortalGate>{@render children()}</PortalGate>",
  "\t{/if}",
  "{/snippet}\"\"\",1)",
  "open(p,'w').write(s)",
].join("\n");

test("the two design skills of a UI build are parts for a markup change, and the build reads are not (p548)", () => {
  const kind = live.kinds.find(one => one.key === "ui_build")!;
  const only = kind.parts.filter(part => part.markupOnly).map(part => part.tokens[0]);
  assert.deepEqual(only, ["virev-design", "frontend-design"]);
  for (const skill of ["modern-web-guidance", "frontend-implementation"]) assert.ok(kind.parts.some(part => part.tokens.includes(skill) && !part.markupOnly), `${skill} is a build read`);
});

test("a component write with script lines and bare wrappers changes no markup, and a tag, a class or a stylesheet does (#1128 p379)", () => {
  assert.equal(changesMarkup(call("ipython", P379)), false);
  assert.equal(changesMarkup(write("/s/swap/apps/api-portal/src/lib/onboarding/intro-close.svelte.ts", "export type ClosedRead = () => readonly string[] | undefined;")), undefined, "a rune module is no component");
  assert.equal(changesMarkup(write("src/Keys.svelte", "<script lang=\"ts\">\n\tconst rows: Record<string, Array<number>> = {};\n</script>\n")), false);
  assert.equal(changesMarkup(call("edit", JSON.stringify({ path: "src/Keys.svelte", edits: [{ oldText: "\t<p>Keys</p>", newText: "\t<button class=\"close\">x</button>" }] }))), true);
  assert.equal(changesMarkup(call("ipython", "s=s.replace('<EmptyScreen title=\"Keys\"', '<EmptyScreen id=\"keys\" title=\"Keys\"')\nopen('src/Keys.svelte','w').write(s)")), true, "a component tag with an attribute");
  assert.equal(changesMarkup(call("ipython", "open('src/Keys.svelte','w').write(s.replace('gap-2', 'gap-3').replace('class=\"a\"', 'class=\"b\"'))")), true);
  assert.equal(changesMarkup(write("src/app.css", ".close { top: 0 }")), true);
  assert.equal(changesMarkup(call("ipython", "s=open(p).read().replace('Create key', 'New key')\nopen('src/Keys.svelte','w').write(s)")), true, "a change of words alone shows no script, so it counts");
  assert.equal(changesMarkup(call("ipython", "files=['src/Keys.svelte']\nopen(f'{J}/commit.sh','w').write('node commit.mjs ' + ' '.join(files))")), undefined, "a commit script that names a component writes none");
  assert.equal(changesMarkup(call("ipython", "open('src/lib/keys.ts','w').write(\"import { closer } from './intro-close.svelte';\")")), undefined, "an import is no component path");
  assert.equal(changesMarkup(call("ipython", "r = await bash('cat src/Keys.svelte')")), undefined, "a read writes nothing");
  assert.equal(changesMarkup(call("subagent", JSON.stringify({ task: "edit src/Keys.svelte: add <button class=\"x\">" }))), undefined, "a brief writes nothing");
});
