/**
 * A wiki engine of the test's own: the engine release this box runs (`~/.local/share/sieun-pi-wiki/current`, or the folder
 * `APPS_CHAT_TEST_WIKI_ENGINE` names), started on a free port over a content root and an agents mount in a temp folder that `close` removes.
 * wiki.test.ts wrote into the box's real wiki until 11-29, and 102 of its session folders stood in the owner's Recently updated list.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { WikiEngineConfig } from "../../server/config.ts";
import { WIKI_SPACES } from "../../server/config.ts";

export interface ScratchWiki {
  config: WikiEngineConfig;
  /** The content root on disk, so a test can tell what a write left there. */
  contentRoot: string;
  close(): Promise<void>;
}

const ENGINE_DIR = process.env.APPS_CHAT_TEST_WIKI_ENGINE ?? join(homedir(), ".local/share/sieun-pi-wiki/current/apps/wiki");

/** Why no scratch engine can start on this box, or false when one can. */
export const noWikiEngine: string | false = existsSync(join(ENGINE_DIR, "build/handler.js")) ? false : `no built wiki engine at ${ENGINE_DIR}`;

const page = (title: string, body: string): string => `<!--wiki ${JSON.stringify({ title, description: `${title}, a page of the test's wiki.` })}-->\n<h1>${title}</h1>\n${body}\n`;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

/** Starts the engine over a new content root that holds `pages` (content path to title) and the home page. */
export async function startWikiEngine(pages: Record<string, string>): Promise<ScratchWiki> {
  const root = mkdtempSync(join(tmpdir(), "apps-chat-wiki-"));
  const contentRoot = join(root, "content");
  for (const [path, title] of Object.entries({ "index.html": "Home", ...pages })) {
    mkdirSync(dirname(join(contentRoot, path)), { recursive: true });
    writeFileSync(join(contentRoot, path), page(title, "<p>A page of the test's wiki.</p>"));
  }
  mkdirSync(join(root, "agents"));
  const port = await freePort();
  const output: string[] = [];
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ENGINE_DIR,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, HOME: root, TMPDIR: root, TZ: "Etc/UTC", WIKI_EDITABLE: "true", WIKI_HOST: "127.0.0.1", WIKI_PORT: String(port),
      WIKI_CONFIG: join(root, "no-wiki-config.json"), WIKI_CONTENT_ROOT: contentRoot, WIKI_AGENTS_ROOT: join(root, "agents"), WIKI_MIRROR_ROOT: root,
    },
  });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => output.push(String(chunk)));
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  const config: WikiEngineConfig = { origin: `http://127.0.0.1:${port}`, base: "/wiki", spaces: WIKI_SPACES };
  const close = async () => {
    child.kill("SIGTERM");
    await exited;
    rmSync(root, { recursive: true, force: true });
  };
  for (;;) {
    if (child.exitCode !== null) {
      await close();
      throw new Error(`The wiki engine at ${ENGINE_DIR} exited ${child.exitCode} at start: ${output.join("").slice(-2000)}`);
    }
    if (await fetch(`${config.origin}${config.base}/api/agent/health`).then(r => r.ok, () => false)) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return { config, contentRoot, close };
}
