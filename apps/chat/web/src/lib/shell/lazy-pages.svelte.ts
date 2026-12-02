import type { Component } from "svelte";
import { parseHash, MESSAGES_VIEWS } from "$lib/router.svelte";

/**
 * A page the first screen of a room does not draw, in a chunk of its own. `component` is set once its chunk ran; `load` fetches it once.
 * On 12-02 these pages were 383 KB of the 880 KB raw index script, about 105 KB of its 245 KB on the wire, and a cold load waited for
 * them before a room's rows (~/work/d2-lazy-pages/summary.md).
 */
export class LazyPage<P extends Record<string, unknown>> {
  component = $state<Component<P> | undefined>();
  #loading: Promise<Component<P>> | undefined;
  readonly #fetch: () => Promise<{ default: Component<P> }>;

  constructor(fetch: () => Promise<{ default: Component<P> }>) {
    this.#fetch = fetch;
  }

  load(): Promise<Component<P>> {
    this.#loading ??= this.#fetch().then(
      (module) => (this.component = module.default),
      (error: unknown) => {
        this.#loading = undefined;
        throw error;
      },
    );
    return this.#loading;
  }
}

export const PAGES = {
  agents: new LazyPage(() => import("$pages/agents/AgentsPage.svelte")),
  board: new LazyPage(() => import("$pages/board/BoardPage.svelte")),
  settings: new LazyPage(() => import("$pages/settings/SettingsPage.svelte")),
  search: new LazyPage(() => import("$pages/search/SearchPage.svelte")),
  searchDialog: new LazyPage(() => import("$pages/search/SearchDialog.svelte")),
  "for-you": new LazyPage(() => import("$pages/board/ForYouPage.svelte")),
  saved: new LazyPage(() => import("$pages/later/LaterPage.svelte")),
  wiki: new LazyPage(() => import("$pages/wiki/WikiPage.svelte")),
  drafts: new LazyPage(() => import("$pages/drafts/DraftsPage.svelte")),
  unreads: new LazyPage(() => import("$pages/unreads/UnreadsPage.svelte")),
  skillPane: new LazyPage(() => import("$pages/skills/SkillPane.svelte")),
};

/** The lazy page an address draws, if any, so main.ts fetches it while it reads the kept pages instead of after the mount. */
export function pageOf(hash: string): { load(): Promise<unknown> } | undefined {
  const route = parseHash(hash);
  if (route.page === "messages") {
    const head = route.rest[0];
    return head && head !== "new" && (MESSAGES_VIEWS as readonly string[]).includes(head) ? PAGES[head as Exclude<(typeof MESSAGES_VIEWS)[number], "new">] : undefined;
  }
  return route.page === "agents" || route.page === "board" || route.page === "settings" || route.page === "search" ? PAGES[route.page] : undefined;
}

/** Loads every lazy page, so a click on any of them later draws it with no wait. */
export function loadPages(): void {
  for (const page of Object.values(PAGES)) page.load().catch(() => undefined);
}

/** Loads the lazy pages once the page load's first screen painted, or at once while the page is hidden, when no one waits on its link. */
export function loadPagesAfter(firstScreen: Promise<void>): void {
  const hidden = new Promise<void>((resolve) => {
    const check = () => document.visibilityState === "hidden" && resolve();
    check();
    document.addEventListener("visibilitychange", check);
  });
  void Promise.race([firstScreen, hidden]).then(loadPages);
}
