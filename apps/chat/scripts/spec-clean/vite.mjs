// Builds or serves a release folder's web client with the overlay's web/ files swapped in, writing only under the run's own folder.
// node vite.mjs build <outDir> <cacheDir> | node vite.mjs serve <port> <cacheDir>, run from the release's apps/chat/web.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cssImports } from "./css-imports.mjs";
import { overlayFromEnv } from "./overlay.mjs";

const [command, target, cacheDir] = process.argv.slice(2);
const overlay = overlayFromEnv();
if (!overlay || !["build", "serve"].includes(command) || !target || !cacheDir) {
  console.error("usage (with the env scripts/spec-clean.mjs sets): node vite.mjs build <outDir> <cacheDir> | serve <port> <cacheDir>");
  process.exit(2);
}
const web = join(overlay.release, "web");
const { build, createServer } = await import(pathToFileURL(join(web, "node_modules/vite/dist/node/index.js")).href);
// The release's own config, imported here rather than given to vite as a file, because vite bundles a config file into node_modules/.vite-temp.
const { default: config } = await import(pathToFileURL(join(web, "vite.config.ts")).href);

const swapped = new Map([...overlay.files].filter(([path]) => path.startsWith("web/")).map(([path, source]) => [join(overlay.release, path), source]));
const clean = id => id.split("?")[0];
const css = cssImports(swapped);
/**
 * The checkout's web folder, for a package the overlay's web/package.json adds: the release's node_modules lacks it until a release runs
 * npm ci with the new lock, so a bare import of a package the release lacks resolves as if the checkout's web/src imported it.
 */
const checkoutWeb = process.env.SPEC_CLEAN_REPO ? join(process.env.SPEC_CLEAN_REPO, "apps/chat/web") : null;
const packageOf = source => source.split("/").slice(0, source.startsWith("@") ? 2 : 1).join("/");
const addedPackage = source => checkoutWeb && /^[@\w]/.test(source) && !source.includes(":")
  && !existsSync(join(web, "node_modules", packageOf(source))) && existsSync(join(checkoutWeb, "node_modules", packageOf(source)));
/**
 * Loads each swapped file from its source, resolves an import of a file the overlay adds that the release lacks, and points a CSS file's
 * @import of a swapped file at its source (css-imports.mjs).
 */
const overlayPlugin = {
  name: "spec-clean-overlay",
  enforce: "pre",
  resolveId(source, importer) {
    if (addedPackage(source)) return this.resolve(source, join(checkoutWeb, "src/main.ts"), { skipSelf: true });
    const base = source.startsWith("/") ? source : source.startsWith(".") && importer ? resolve(clean(importer), "..", source) : null;
    if (!base) return null;
    return ["", ".ts", ".js", ".svelte", ".svelte.ts"].map(ext => base + ext).find(path => swapped.has(path)) ?? null;
  },
  load(id) {
    const source = id.includes("?") ? undefined : swapped.get(id);
    if (source) css.loaded(id);
    return source ? readFileSync(source, "utf8") : null;
  },
  transform(code, id) {
    if (!id.endsWith(".css")) return null;
    const out = css.rewrite(code, clean(id));
    return out === code ? null : { code: out, map: null };
  },
};

/** A worker bundle gets only `worker.plugins`, so without the overlay there a swapped worker file was built from the release's copy. */
const worker = { ...config.worker, plugins: () => [overlayPlugin, ...(config.worker?.plugins?.() ?? [])] };
const inline = { ...config, configFile: false, root: web, cacheDir, plugins: [overlayPlugin, ...(config.plugins ?? [])], worker };
if (command === "build") {
  await build({ ...inline, logLevel: "warn", build: { ...config.build, outDir: target, emptyOutDir: true } });
  // vite copies web/public as it is and runs no plugin over it, so a swapped public file goes into the build by hand.
  const publicDir = join(web, "public");
  for (const [path, source] of swapped) if (path.startsWith(publicDir + "/")) {
    mkdirSync(dirname(join(target, relative(publicDir, path))), { recursive: true });
    copyFileSync(source, join(target, relative(publicDir, path)));
  }
  const unread = css.unread();
  if (unread.length) {
    console.error(`spec-clean: the build read no overlay source for ${unread.join(", ")}, so it holds the release's copy or none. A CSS file that only another CSS file's @import reaches is swapped when that importer is a module of the build.`);
    process.exit(1);
  }
} else {
  const server = await createServer({ ...inline, server: { ...config.server, host: "127.0.0.1", port: Number(target), strictPort: true, watch: null } });
  await server.listen();
  console.log(`spec-clean vite on http://127.0.0.1:${target}`);
}
