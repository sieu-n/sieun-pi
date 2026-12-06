<script lang="ts">
  import Shell from "$lib/shell/Shell.svelte";
  import Toaster from "$lib/ui/Toaster.svelte";
  import { trackKeyboardNavigation, composing } from "$lib/ui/keyboard";
  import { SHORTCUT_GROUPS, matches, type Shortcut, type ShortcutId } from "$lib/shortcuts";
  import { nextStop } from "$lib/shell/conversation-order";
  import { sidebar } from "$lib/shell/sidebar.svelte";
  import { shortcutsSheet } from "$lib/shell/shortcuts-sheet.svelte";
  import ShortcutsSheet from "$lib/shell/ShortcutsSheet.svelte";
  import { laterHref } from "$lib/later.svelte";
  import MemoPrompt from "$lib/MemoPrompt.svelte";
  import { markAllRead, unreadsHref } from "$lib/unreads.svelte";
  import { forYouHref } from "$pages/board/chips";
  import { router, hrefFor } from "$lib/router.svelte";
  import { search } from "$lib/shell/search.svelte";
  import { renameDialog } from "$lib/shell/rename-dialog.svelte";
  import { profileCard } from "$lib/shell/profile-card.svelte";
  import "$lib/shell/theme.svelte";
  import { initZoom, stepZoom } from "$lib/shell/zoom.svelte";
  import { navHistory } from "$lib/shell/nav-history.svelte";
  import ChannelPage from "$pages/channel/ChannelPage.svelte";
  import RenameChannelDialog from "$pages/channel/RenameChannelDialog.svelte";
  import AgentProfileCard from "$pages/agents/AgentProfileCard.svelte";
  import { PAGES } from "$lib/shell/lazy-pages.svelte";
  import LazyView from "$lib/shell/LazyView.svelte";
  import ArtifactViewer from "$lib/shell/ArtifactViewer.svelte";
  import { me } from "$lib/api";
  import { isStale, pageEntry } from "$lib/api/stale";
  import { reloadWhenSafe } from "$lib/api/reload";
  import { toast } from "$lib/ui/toast.svelte";

  trackKeyboardNavigation();
  initZoom();
  const SHORTCUTS = SHORTCUT_GROUPS.flatMap((g): readonly (Shortcut & { id: ShortcutId })[] => g.shortcuts);
  window.addEventListener("swfactory:menu", onMenu);

  // A tab left open across a release runs the old bundle, whose sends the new server may refuse. It reloads itself once the tab is hidden
  // or out of focus and nothing is on its way (lib/api/reload.ts), and offers a Reload until then. Drafts and unsent posts outlive it.
  let staleShown = false;
  $effect(() => {
    if (staleShown || !isStale(me.value?.web, pageEntry())) return;
    staleShown = true;
    reloadWhenSafe();
    toast.show("A new version of the chat is out. It loads when you switch away, or reload now.", { duration: 0, action: { label: "Reload", run: () => location.reload() } });
  });

  /** What each global key in lib/shortcuts.ts does. A key handled inside one view, such as U, has no entry here. */
  const ACTIONS: Partial<Record<ShortcutId, () => void>> = {
    search: () => search.toggle({ kind: "global" }),
    "prev-conversation": () => goStop(-1, false),
    "next-conversation": () => goStop(1, false),
    "prev-unread": () => goStop(-1, true),
    "next-unread": () => goStop(1, true),
    dms: () => router.navigate(hrefFor("messages", ["new"], { kind: "dm" })),
    "for-you": () => router.navigate(forYouHref()),
    later: () => router.navigate(laterHref()),
    "all-unreads": () => router.navigate(unreadsHref()),
    "mark-all-read": () => void markAllRead(),
    messages: () => router.navigate(router.tabHref("messages")),
    agents: () => router.navigate(router.tabHref("agents")),
    board: () => router.navigate(router.tabHref("board")),
    settings: () => router.navigate(hrefFor("settings", ["usage"])),
    back: () => navHistory.back(),
    forward: () => navHistory.forward(),
    "new-dm": () => router.navigate(hrefFor("messages", ["new"], { kind: "dm" })),
    sidebar: () => sidebar.toggle(),
    "zoom-in": () => stepZoom(0.1),
    "zoom-out": () => stepZoom(-0.1),
    "zoom-reset": () => stepZoom(null),
    shortcuts: () => shortcutsSheet.toggle(),
  };
  /** Keys that still work while a dialog or a menu is open; the rest wait until it closes. */
  const OVER_DIALOGS: ReadonlySet<ShortcutId> = new Set(["search", "shortcuts", "zoom-in", "zoom-out", "zoom-reset"]);

  function goStop(step: 1 | -1, unreadOnly: boolean) {
    const stop = nextStop(step, unreadOnly);
    if (stop) router.navigate(stop.href);
    else if (unreadOnly) toast.show("No unread conversations");
  }

  const TEXT_INPUTS: ReadonlySet<string> = new Set(["text", "search", "url", "email", "tel", "password", "number"]);

  /** Cmd+Left and Cmd+Right move the caret in a text box that holds text; in an empty one, such as a fresh message box, they go back or forward. */
  function movesCaret(e: KeyboardEvent): boolean {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return false;
    const box = e.target;
    if (box instanceof HTMLTextAreaElement) return box.value !== "";
    if (box instanceof HTMLInputElement) return TEXT_INPUTS.has(box.type) && box.value !== "";
    return box instanceof HTMLElement && box.isContentEditable && (box.textContent ?? "") !== "";
  }

  /** Back and Forward run before any part sees the key, so a focused tab strip, card grid or toolbar never takes Cmd+Left as its own arrow. */
  const BEFORE_PARTS: ReadonlySet<ShortcutId> = new Set(["back", "forward"]);

  function onKeydown(e: KeyboardEvent, capture = false) {
    if (e.defaultPrevented || composing(e)) return;
    const hit = SHORTCUTS.find((s) => ACTIONS[s.id] && matches(e, s));
    if (!hit || BEFORE_PARTS.has(hit.id) !== capture || movesCaret(e)) return;
    if (!OVER_DIALOGS.has(hit.id) && document.querySelector("dialog[open], [role=menu]")) return;
    e.preventDefault();
    ACTIONS[hit.id]?.();
  }

  /** The Mac app's menu items, such as Settings… with Cmd+, (apps/desktop), send the shortcut id they stand for. */
  function onMenu(e: Event) {
    const id = (e as CustomEvent<unknown>).detail;
    const hit = SHORTCUTS.find((s) => s.id === id);
    if (hit) ACTIONS[hit.id]?.();
  }
</script>

<svelte:window onkeydown={(e) => onKeydown(e)} onkeydowncapture={(e) => onKeydown(e, true)} />

<Shell>
  {#if router.route.page === "messages"}
    {#if router.messagesView && router.messagesView !== "new"}<LazyView page={PAGES[router.messagesView]} />{:else}<ChannelPage />{/if}
  {:else if router.route.page === "agents" || router.route.page === "board" || router.route.page === "settings" || router.route.page === "search"}
    <LazyView page={PAGES[router.route.page]} />
  {:else if router.route.page === "ui"}
    {#await import("$lib/ui/gallery/Gallery.svelte") then m}<m.default />{/await}
  {/if}
</Shell>

{#if search.isOpen || PAGES.searchDialog.component}<LazyView page={PAGES.searchDialog} props={{ open: search.isOpen, scope: search.scope, query: search.query, onclose: () => search.close() }} />{/if}
{#if renameDialog.target}<RenameChannelDialog target={renameDialog.target} onclose={() => renameDialog.close()} />{/if}
{#if profileCard.target}{#key profileCard.target}<AgentProfileCard {...profileCard.target} onclose={() => profileCard.close()} />{/key}{/if}
<ArtifactViewer />
<ShortcutsSheet />
<Toaster />
<MemoPrompt />
