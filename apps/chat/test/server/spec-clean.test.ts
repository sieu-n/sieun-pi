import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cssImports } from "../../scripts/spec-clean/css-imports.mjs";
import { overlayHooks } from "../../scripts/spec-clean/overlay.mjs";

const dir = mkdtempSync(join(tmpdir(), "spec-clean-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const release = join(dir, "release/apps/chat");
mkdirSync(join(release, "server"), { recursive: true });
mkdirSync(join(release, "test"), { recursive: true });
writeFileSync(join(release, "package.json"), '{ "type": "module" }\n');
writeFileSync(join(release, "server/swapped.ts"), 'export const name: string = "release";\n');
writeFileSync(join(release, "server/kept.ts"), 'export const name: string = "release kept";\n');
writeFileSync(join(release, "test/helpers.ts"), "export const helper = 1;\n");
writeFileSync(join(release, "test/x.spec.ts"), 'import "./helpers.ts";\n');
const source = join(dir, "source.ts");
writeFileSync(source, 'export const name: string = "overlay";\n');
const spec = join(dir, "x.spec.ts");
writeFileSync(spec, 'import "./helpers.ts";\n');
const url = (path: string) => pathToFileURL(join(release, path)).href;
const files = new Map([["server/swapped.ts", source], ["test/x.spec.ts", spec]]);

/** Node's default load, reduced to reading the file at the URL. */
const read = (href: string) => ({ format: "module-typescript" as const, source: `// read ${fileURLToPath(href)}` });
const loading = { conditions: [], format: undefined, importAttributes: {} };
const from = (parentURL?: string) => ({ conditions: [], importAttributes: {}, parentURL });

test("source mode serves a swapped file's source for its release URL and leaves an unnamed file alone", () => {
  const { load } = overlayHooks({ release, files }, "source");
  const swapped = load(url("server/swapped.ts"), loading, read);
  assert.equal(swapped.source, 'export const name: string = "overlay";\n');
  assert.equal(swapped.format, "module-typescript", "the swap keeps the format the release file loads with");
  assert.equal(load(url("server/kept.ts"), loading, read).source, `// read ${join(release, "server/kept.ts")}`);
});

test("redirect mode resolves a swapped test file to its source, and the source's imports to the release's files", () => {
  const { resolve } = overlayHooks({ release, files }, "redirect");
  const next = (specifier: string, context?: { parentURL?: string | undefined }) => ({ url: new URL(specifier, context?.parentURL).href, format: "module-typescript" as const });
  assert.equal(resolve(url("test/x.spec.ts"), from(), next).url, pathToFileURL(spec).href);
  assert.equal(resolve("./helpers.ts", from(pathToFileURL(spec).href), next).url, url("test/helpers.ts"), "a relative import resolves beside the release path");
  const strict = (specifier: string, context?: { parentURL?: string | undefined }) => {
    if (!/\.[cm]?[jt]s$/.test(specifier)) throw Object.assign(new Error(`Cannot find module ${specifier}`), { code: "ERR_MODULE_NOT_FOUND" });
    return next(specifier, context);
  };
  assert.equal(resolve("./helpers", from(pathToFileURL(spec).href), strict).url, url("test/helpers.ts"), "an extensionless import resolves to the release's .ts file");
  assert.equal(resolve(url("server/kept.ts"), from(), next).url, url("server/kept.ts"));
});

test("register.mjs swaps a release file under tsx, keeps an unnamed one, and loads a file only the overlay has", () => {
  const added = join(dir, "added.ts");
  writeFileSync(added, 'enum E { One = 1 }\nexport const name = `added ${E.One}`;\n');
  const main = join(dir, "main.mjs");
  writeFileSync(main, ["swapped.ts", "kept.ts", "added.ts"].map((file, n) => `const m${n} = await import(${JSON.stringify(url(`server/${file}`))});`).join("\n") +
    "\nconsole.log(JSON.stringify([m0.name, m1.name, m2.name]));\n");
  const register = fileURLToPath(new URL("../../scripts/spec-clean/register.mjs", import.meta.url));
  const run = spawnSync(process.execPath, ["--import", register, "--import", import.meta.resolve("tsx"), main], {
    cwd: release,
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: "", SPEC_CLEAN_RELEASE: release, SPEC_CLEAN_OVERLAY: JSON.stringify({ "server/swapped.ts": source, "server/added.ts": added }) },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), ["overlay", "release kept", "added 1"]);
});

test("a CSS file's @import of a swapped CSS file points at the overlay's source, and a swapped CSS file no step read is named", () => {
  // vite inlines an @import by reading the file from disk, so on 11-30 a build with prose.css in the overlay held the release's prose.css.
  const web = join(release, "web/src");
  const sources = new Map([["/o/prose.css", ".prose .mermaid-view { color: red; }\n"], ["/o/base.css", "body { margin: 0; }\n"], ["/o/lost.css", "p { margin: 0; }\n"]]);
  const swapped = new Map([[join(web, "lib/ui/prose.css"), "/o/prose.css"], [join(web, "styles/base.css"), "/o/base.css"], [join(web, "lib/ui/lost.css"), "/o/lost.css"], [join(web, "App.svelte"), "/o/App.svelte"]]);
  const css = cssImports(swapped, path => sources.get(path)!);
  const index = '@import "@fontsource/inter/index.css";\n@import "./tokens.css";\n@import url("./base.css");\n@import "../lib/ui/prose.css";\n';
  assert.equal(css.rewrite(index, join(web, "styles/index.css")), '@import "@fontsource/inter/index.css";\n@import "./tokens.css";\n@import url("/o/base.css");\n@import "/o/prose.css";\n');
  assert.deepEqual(css.unread(), [join(web, "lib/ui/lost.css")], "the file no importer and no load reached, and no file that is not CSS");
  css.loaded(join(web, "lib/ui/lost.css"));
  assert.deepEqual(css.unread(), []);
});

test("a swapped CSS file that an @import reaches and that has a relative @import or url() of its own is refused by name", () => {
  const target = join(release, "web/src/lib/ui/prose.css");
  for (const own of ['@import "./chips.css";', "a { background: url(./dot.png); }", 'a { background: url("../img/dot.png"); }']) {
    const css = cssImports(new Map([[target, "/o/prose.css"]]), () => own);
    assert.throws(() => css.rewrite('@import "../lib/ui/prose.css";', join(release, "web/src/styles/index.css")), new RegExp(`cannot swap ${target.replaceAll(".", "\\.")}: .*index\\.css brings it in with @import`), own);
  }
  const data = cssImports(new Map([[target, "/o/prose.css"]]), () => 'a { background: url("data:image/svg+xml;utf8,x"); }');
  assert.equal(data.rewrite('@import "../lib/ui/prose.css";', join(release, "web/src/styles/index.css")), '@import "/o/prose.css";');
});
