import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import type { AllowedModel } from "../../../config/allowed-models.ts";
import { AGENT_RELAY_PATH, defaultProjects } from "../../../components/prime-relay/agents/protocol.ts";
import type { SkillsConfig } from "./skills.ts";
import type { SkillsReviewConfig } from "./skills-review.ts";
import { parseUsageStoreConfig, type UsageStoreConfig } from "./usage-store.ts";

/**
 * A new thread's model when none is named: Opus 5.5, the owner's pin (c31, back on 2026-11-13 when he retired c221's Fable 5.2), one of
 * config/allowed-models.ts (c185).
 */
export const DEFAULT_MODEL: AllowedModel = "anthropic/claude-opus-5-5";

/** A new thread's thinking level when none is named (c31). */
export const DEFAULT_THINKING = "high";

/** Today's chat, which this server ports from. One constant, so its move to legacy/prime/user-history is a one-line edit. */
export const USER_HISTORY_DIR = "legacy/prime/user-history";

export interface Config {
  port: number;
  listen: string;
  dataDir: string;
  socket: string;
  /** pi-host's index.sqlite, which search reads on its own read-only connection; none on the fixture host. */
  durableIndex?: string;
  fixture: boolean;
  webDir: string;
  box: string;
  /** Prime's shared chat data, read only: the corrections ledger and the hosts registry. */
  sharedDir: string;
  /** Where a `wiki:<path>` link opens: this server's `/wiki` surface (server/wiki). */
  wikiBase: string;
  /** The wiki engine this server's `/wiki` surface fronts (server/wiki/engine.ts). */
  wikiEngine: WikiEngineConfig;
  version: string;
  /** The home folder, which the server refuses as a thread's cwd: no project's AGENTS.md, skills or rules load there. */
  home: string;
  /** Project checkouts a new agent can run in; `server/projects.ts` keeps the ones on this box. */
  projects: string[];
  /**
   * "first" gives a new agent whose maker names no folder the first project: the fixture, whose tests name none. The live server sets
   * none and refuses that create (`App.createAgent`): API portal, made on 11-22 with the first folder, sieun-pi, ran 8 days with
   * sieun-pi's AGENTS.md though its app is in auto-sns-agent, and 0 of its 51 jobs read the app repo's rules (p442).
   */
  projectDefault?: "first";
  /** Where each agent's folder (`<slug>/brief.md`, `<slug>/harness/`) lives on this box: `APPS_CHAT_AGENTS_DIR`, else `~/.pi/agent/agents`. */
  agentsDir: string;
  /**
   * Whether this server writes the `agent.ref` doc into its agents' threads. A test server on the live pi-host turns it off, because its
   * temporary agents would point live threads at a temporary folder.
   */
  agentRefs: boolean;
  /** The hosts registry: `SIEUN_PI_HOSTS`, else `~/.config/sieun-pi/hosts.json`. */
  hostsFile: string;
  /**
   * The skills inventory the Skills section reads (server/skills.ts): `APPS_CHAT_SKILLS_INVENTORY`, else ~/work/skills-health/inventory.json,
   * and its scanner, sieun-pi's scripts/skills-inventory.py run in the checkout at `APPS_CHAT_SKILLS_REPO`, else ~/src/sieun-pi. The fixture
   * reads server/fixture/skills-inventory.json and runs no scanner.
   */
  skills: SkillsConfig;
  /**
   * The skills review (server/skills-review.ts): its state folder `APPS_CHAT_SKILLS_REVIEW_DIR`, else ~/work/skills-review, and the Mac's ssh
   * host `APPS_CHAT_SKILLS_REVIEW_MAC`, else `mac`. The fixture keeps a throwaway set under its data dir instead.
   */
  skillsReview: SkillsReviewConfig;
  /**
   * The consoles table the Consoles section reads (server/consoles.ts): `APPS_CHAT_CONSOLES`, else the auto-sns-agent checkout's
   * apps/infra/metal/config/consoles.json. The fixture reads server/fixture/consoles.json.
   */
  consoles: string;
  /**
   * The Meilisearch search keeps its index in (the Komodo container box-sieun-pi-meilisearch-1): `APPS_CHAT_MEILI_URL` and the master key in `APPS_CHAT_MEILI_KEY_FILE`.
   * Without it, as on the fixture or in a test, the server starts a Meilisearch of its own with a temp folder.
   */
  meili?: { url: string; keyFile: string };
  /**
   * The kinds of record this server keeps in chat.sqlite (json-move.ts), from `APPS_CHAT_DB_KINDS`, a comma list. A kind not named runs its
   * JSON path as before the move, so each move goes live on its own, by a release that names it in the unit's environment
   * (deploy/linux/sieun-pi-apps-chat.service), and leaves the tree green while its code lands.
   */
  dbKinds?: readonly string[];
  /** The store of model calls the Usage page reads (server/usage-store.ts), from the JSON file `APPS_CHAT_USAGE_STORE` names. */
  usageStore?: UsageStoreConfig;
}

/**
 * The wiki engine (sieun-pi apps/wiki) on loopback. `base` is the engine's SvelteKit `paths.base`, "/wiki", so this server's `/wiki/<x>`
 * and the engine's are the same path; an engine at its root takes "". `spaces` are the content root's top folders, so `/wiki/<space>/...` names a page and
 * any other `/wiki/...` path is one of the engine's own routes.
 */
export interface WikiEngineConfig { origin: string; base: string; spaces: string[] }

export const WIKI_SPACES = ["index.html", "apps", "domains", "projects", "experiments", "archive", "sessions", "agents", "@code"];

/** One box whose agent relay this server dials: each host in the registry with `roles.agents` and an `agentRelayPort`. */
export interface AgentHostConfig { box: string; label: string; url: string; token: string; self: boolean }

interface RegistryEntry { name: string; label?: string; address: string; agentRelayPort?: number; agentRelayToken?: string; roles?: { agents?: unknown } }

/** A token as the registry stores it: `file:<path>`, relative to the registry's folder or absolute, or the token itself. */
export function registryToken(value: string | undefined, registryDir: string): string | undefined {
  if (!value) return undefined;
  if (!value.startsWith("file:")) return value;
  const path = value.slice("file:".length);
  try {
    return readFileSync(isAbsolute(path) ? path : join(registryDir, path), "utf8").trim();
  } catch {
    return undefined;
  }
}

/**
 * The boxes with an agent relay. A box without `roles.agents` gets no relay client; the chat's own box then keeps its local pi-host socket,
 * so metal works before its relay is installed. A host whose token cannot be read is left out with a line in `log`.
 */
export function readAgentHosts(file: string, box: string, log: (line: string) => void = () => {}): AgentHostConfig[] {
  let hosts: RegistryEntry[];
  try {
    hosts = (JSON.parse(readFileSync(file, "utf8")) as { hosts?: RegistryEntry[] }).hosts ?? [];
  } catch (error) {
    log(`hosts registry ${file} not read, only the local pi-host serves: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
  return hosts.flatMap(h => {
    if (!h.roles?.agents || !h.agentRelayPort) return [];
    const token = registryToken(h.agentRelayToken, dirname(file));
    if (!token) {
      log(`hosts registry: ${h.name} has roles.agents but no readable agentRelayToken, so it gets no relay client`);
      return [];
    }
    return [{ box: h.name, label: h.label ?? h.name, url: `ws://${h.address}:${h.agentRelayPort}${AGENT_RELAY_PATH}`, token, self: h.name === box }];
  });
}

/**
 * The fixture's home folder, projects, agent folders, skills inventory and skills review folder, under its data dir, as `seedFixture` creates
 * them. A test server takes them through `fixtureConfig`. Spread over a live `readConfig([])`, a test read the live 36 MB skills inventory on
 * 11-23, and its parse held its event loop 4.9 s at a box load of 750.
 */
export function fixtureFolders(dataDir: string): Pick<Config, "home" | "projects" | "projectDefault" | "agentsDir" | "skills" | "skillsReview"> {
  return {
    home: join(dataDir, "home"), projects: [join(dataDir, "work", "harness"), join(dataDir, "work", "crawler")], projectDefault: "first", agentsDir: join(dataDir, "agent-folders"),
    skills: { inventory: join(resolve(import.meta.dirname, ".."), "server/fixture/skills-inventory.json"), scanner: null },
    skillsReview: { dir: join(dataDir, "skills-review"), fixture: true, macHost: null },
  };
}

/**
 * A test server's config: the fixture's config on `dataDir` with port 0, the box "test-box", the fixture's folders and a hosts file of its
 * own, then `over`. It reads no live path the fixture leaves out, such as the live skills inventory, whose scan a test server on the live
 * config started at boot on 12-05: 12 such scans outlived their servers with 34 GB, and one became the live skills DB's use counts.
 */
export function fixtureConfig(dataDir: string, over: Partial<Config> = {}): Config {
  return { ...readConfig(["--fixture", "--data-dir", dataDir, "--port", "0"]), box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json"), ...over };
}

export function readConfig(argv = process.argv.slice(2), env = process.env): Config {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: "string" },
      listen: { type: "string" },
      "data-dir": { type: "string" },
      socket: { type: "string" },
      "durable-index": { type: "string" },
      fixture: { type: "boolean" },
      "web-dir": { type: "string" },
      version: { type: "string" },
    },
  });
  const appDir = resolve(import.meta.dirname, "..");
  const fixture = values.fixture ?? env.APPS_CHAT_FIXTURE === "1";
  const runtime = env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`;
  const home = homedir();
  const dataDir = resolve(values["data-dir"] ?? env.APPS_CHAT_DATA_DIR ?? join(homedir(), ".pi/agent/chat"));
  return {
    port: Number(values.port ?? env.APPS_CHAT_PORT ?? 5184),
    listen: values.listen ?? "127.0.0.1",
    dataDir,
    socket: values.socket ?? env.PI_HOST_SOCKET ?? join(runtime, "pi-host/host.sock"),
    ...(fixture ? {} : { durableIndex: resolve(values["durable-index"] ?? env.PI_HOST_DURABLE_INDEX ?? join(homedir(), ".prime/agent/pi-host/durable/index.sqlite")) }),
    fixture,
    webDir: resolve(values["web-dir"] ?? join(appDir, "web/dist")),
    box: env.APPS_CHAT_BOX ?? hostname(),
    sharedDir: env.AGENT_CHAT_SHARED_DIR ?? join(homedir(), ".prime/agent/browser-chat"),
    wikiBase: env.APPS_CHAT_WIKI_BASE ?? "https://us-metal02-dev.tail0c093d.ts.net:5184/wiki",
    wikiEngine: {
      origin: (env.APPS_CHAT_WIKI_ENGINE ?? "http://127.0.0.1:5176").replace(/\/+$/, ""),
      base: (env.APPS_CHAT_WIKI_ENGINE_BASE ?? "/wiki").replace(/\/+$/, ""),
      spaces: env.APPS_CHAT_WIKI_SPACES ? env.APPS_CHAT_WIKI_SPACES.split(":").filter(Boolean) : WIKI_SPACES,
    },
    version: values.version ?? env.APPS_CHAT_VERSION ?? releaseVersion(appDir),
    home,
    projects: env.APPS_CHAT_PROJECTS ? env.APPS_CHAT_PROJECTS.split(":").filter(Boolean) : defaultProjects(home),
    agentsDir: resolve(env.APPS_CHAT_AGENTS_DIR ?? (fixture ? join(dataDir, "agent-folders") : join(home, ".pi/agent/agents"))),
    agentRefs: true,
    hostsFile: resolve(env.SIEUN_PI_HOSTS ?? join(home, ".config/sieun-pi/hosts.json")),
    skills: fixture ? { inventory: join(appDir, "server/fixture/skills-inventory.json"), scanner: null } : skillsConfig(env, home),
    skillsReview: fixture
      ? { dir: join(dataDir, "skills-review"), fixture: true, macHost: null }
      : { dir: resolve(env.APPS_CHAT_SKILLS_REVIEW_DIR ?? join(home, "work/skills-review")), fixture: false, macHost: env.APPS_CHAT_SKILLS_REVIEW_MAC ?? "mac" },
    consoles: fixture
      ? join(appDir, "server/fixture/consoles.json")
      : resolve(env.APPS_CHAT_CONSOLES ?? join(home, "Documents/Github/auto-sns-agent/apps/infra/metal/config/consoles.json")),
    dbKinds: (env.APPS_CHAT_DB_KINDS ?? "").split(",").map(kind => kind.trim()).filter(Boolean),
    ...(!fixture && env.APPS_CHAT_USAGE_STORE ? { usageStore: parseUsageStoreConfig(JSON.parse(readFileSync(resolve(env.APPS_CHAT_USAGE_STORE), "utf8"))) } : {}),
    ...(!fixture && env.APPS_CHAT_MEILI_URL ? { meili: { url: env.APPS_CHAT_MEILI_URL, keyFile: resolve(env.APPS_CHAT_MEILI_KEY_FILE ?? join(home, ".config/meilisearch/master.key")) } } : {}),
  };
}

function skillsConfig(env: NodeJS.ProcessEnv, home: string): SkillsConfig {
  const inventory = resolve(env.APPS_CHAT_SKILLS_INVENTORY ?? join(home, "work/skills-health/inventory.json"));
  const repo = resolve(env.APPS_CHAT_SKILLS_REPO ?? join(home, "src/sieun-pi"));
  return { inventory, scanner: { command: "python3", args: ["scripts/skills-inventory.py", "--out", inventory], cwd: repo } };
}

/** The release's short sha from the release.json scripts/release-apps-chat.mjs writes at the release root, else "dev". */
function releaseVersion(appDir: string): string {
  try {
    return String((JSON.parse(readFileSync(join(appDir, "../../release.json"), "utf8")) as { sha: string }).sha).slice(0, 7);
  } catch {
    return "dev";
  }
}
