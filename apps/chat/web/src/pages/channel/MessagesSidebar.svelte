<script lang="ts">
  import { untrack } from "svelte";
  import IconButton from "$lib/ui/IconButton.svelte";
  import Avatar from "$lib/ui/Avatar.svelte";
  import Menu from "$lib/ui/Menu.svelte";
  import Picker from "$lib/ui/Picker.svelte";
  import Popover from "$lib/ui/Popover.svelte";
  import EmojiPicker from "./EmojiPicker.svelte";
  import type { PickerItem } from "$lib/ui/types";
  import type { Anchor } from "$lib/ui/floating";
  import type { MenuAction, MenuEntry } from "$lib/ui/menu";
  import { agents, api, jobs, me, reads, sidebarRowShown, view, type ConversationSummary } from "$lib/api";
  import { toast } from "$lib/ui/toast.svelte";
  import { conversationHref, hrefFor, router } from "$lib/router.svelte";
  import SidebarFrame from "$lib/shell/SidebarFrame.svelte";
  import SidebarSection from "$lib/shell/SidebarSection.svelte";
  import SidebarRow from "$lib/shell/SidebarRow.svelte";
  import SectionDialog from "$lib/shell/SectionDialog.svelte";
  import { sidebar, soloGroups } from "$lib/shell/sidebar.svelte";
  import { renameDialog } from "$lib/shell/rename-dialog.svelte";
  import {
    SECTION_DRAG_TYPE,
    dragSource,
    dropZone,
    groupRows,
    roomTypes,
    sidebarSections,
    visibleRows,
    type BuiltinSection,
    type CustomSection,
    type SectionId,
    type SectionKey,
    type SectionSort,
  } from "$lib/shell/sidebar-sections.svelte";
  import { forYouHref } from "$pages/board/chips";
  import { later, laterHref } from "$lib/later.svelte";
  import { wikiHref } from "$pages/wiki/wiki-pages";
  import { drafts, draftsHref } from "$lib/drafts.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import { openTestRoom, roomActions, rowUnread, sidebarRooms, starredRows, unstarred } from "$lib/shell/room-actions.svelte";
  import { isUnread, markAllRead, unreadRooms, unreadsHref } from "$lib/unreads.svelte";
  import HostBadge from "$pages/agents/HostBadge.svelte";

  const current = $derived(router.conversationId);
  const names = (row: ConversationSummary): string[] => row.working.map((w) => w.name);
  /** Slack's pencil on a room whose box holds a draft, left off the open room, whose box shows the draft itself. */
  const hasDraft = (row: ConversationSummary): boolean => row.id !== current && drafts.inRoom(row.id);
  // Thread drafts saved before 11-22 find their room as the jobs and channels load (lib/drafts.svelte.ts).
  $effect(() => {
    if (jobs.list.length || sidebar.data.channels.length) untrack(() => void drafts.resolveLegacy());
  });
  const starred = $derived(starredRows(current));
  const rooms = $derived(sidebarRooms());
  $effect(() => void openTestRoom.load(current));
  const solo = $derived(soloGroups(unstarred(rooms.solo, current)));
  const forYouSelected = $derived(router.messagesView === "for-you");
  later.start();
  const groups = $derived(groupRows(unstarred(rooms.channels, current), unstarred(rooms.dms, current), sidebarSections.model));
  $effect(() => sidebarSections.migrate());
  const folded = (id: BuiltinSection | SectionId): boolean => sidebarSections.isFolded(id);
  /** A folded section still shows the open conversation and every unread one, as Slack does. */
  const shown = (rows: readonly ConversationSummary[], id: BuiltinSection | SectionId): ConversationSummary[] =>
    visibleRows(rows, folded(id), (row) => row.id === current || rowUnread(row).unread > 0 || rowUnread(row).fresh);
  const rowsOf = (id: string): ConversationSummary[] => groups.sections.find((s) => s.section.id === id)?.rows ?? [];
  const newChannel = () => router.navigate(hrefFor("messages", ["new"], { kind: "channel" }));
  const newSolo = () => router.navigate(hrefFor("messages", ["new"], { kind: "solo" }));

  /** The one open sidebar menu: a channel row's, a section header's or the Channels header's, keyed so its "..." shows as pressed. */
  let menu = $state<{ key: string; anchor: Anchor; items: MenuEntry[] } | null>(null);

  /** The Channels menu's Archived channels list: picking one opens it read-only, with Unarchive in its banner. */
  let archivedOpen = $state(false);
  let archivedAnchor = $state<Anchor | null>(null);
  const archivedRooms = view(() => (archivedOpen ? reads.archivedRooms() : null));
  const archivedItems = $derived<PickerItem[]>(
    (archivedRooms.value ?? []).filter((room) => room.kind === "channel").map((room) => ({ id: room.id, label: room.name, icon: "hash", ...(room.agenda ? { detail: room.agenda } : {}) })),
  );

  /** The open emoji picker for a channel's or a section's icon, as Notion's page icon has: `set` saves a pick, and null removes it. */
  let iconPick = $state<{ anchor: Anchor; label: string; emoji?: string; set: (emoji: string | null) => void } | null>(null);

  function pickChannelEmoji(row: ConversationSummary, anchor: Anchor): void {
    const set = (emoji: string | null) =>
      void api
        .updateRoom(row.id, { emoji })
        .then(async () => {
          if (openTestRoom.row?.id === row.id) await openTestRoom.load(row.id, true);
        })
        .catch(() => toast.error(`Could not change the emoji of #${row.name}`));
    iconPick = { anchor, label: `Emoji for #${row.name}`, ...(row.emoji ? { emoji: row.emoji } : {}), set };
  }

  function pickSectionEmoji(section: CustomSection, anchor: Anchor): void {
    iconPick = { anchor, label: `Emoji for ${section.name}`, ...(section.emoji ? { emoji: section.emoji } : {}), set: (emoji) => sidebarSections.setEmoji(section.id, emoji) };
  }

  /** A menu's Add emoji or Change emoji, which opens the picker where the menu was. */
  function emojiItem(emoji: string | undefined, open: (anchor: Anchor) => void): MenuEntry {
    return { id: "emoji", label: emoji ? "Change emoji" : "Add emoji", icon: "smile", onselect: () => menu && open(menu.anchor) };
  }

  function openMenu(key: string, anchor: Anchor, items: MenuEntry[]): void {
    menu = { key, anchor, items };
  }

  function contextMenu(e: MouseEvent, key: string, items: MenuEntry[]): void {
    e.preventDefault();
    openMenu(key, { x: e.clientX, y: e.clientY }, items);
  }

  /** The items every conversation row's menu starts with, whatever its kind. */
  function rowMenu(row: ConversationSummary): MenuEntry[] {
    return [
      {
        id: "read",
        label: "Mark as read",
        icon: "check",
        disabled: !(row.unread > 0 || row.hasNew),
        onselect: () => void api.readAll([row.id]).catch(() => toast.error(`Could not mark ${row.name} as read`)),
      },
      {
        id: "link",
        label: "Copy link",
        icon: "link",
        onselect: () => void navigator.clipboard.writeText(`${location.origin}${location.pathname}${conversationHref(row.id)}`).then(() => toast.show("Link copied")),
      },
    ];
  }

  function dmMenu(row: ConversationSummary): MenuEntry[] {
    const agent = row.agent;
    const open: MenuEntry[] = agent ? [{ type: "separator" }, { id: "agent", label: "Open agent", icon: "robot", onselect: () => router.navigate(hrefFor("agents", [agent])) }] : [];
    return [...rowMenu(row), ...open, { type: "separator" }, moveMenu(row, "Direct messages"), { type: "separator" }, ...roomActions(row.id)];
  }

  /** A channel's or DM's Move to: each custom section, its home section and a new section, leaving out the one it sits in. */
  function moveMenu(row: ConversationSummary, home: string): MenuEntry {
    const at = sidebarSections.sectionOf(row.id);
    const to = (id: SectionId | null, label: string): MenuAction => ({ id: id ?? "home", label, onselect: () => sidebarSections.move(row.id, id) });
    const targets = [...sidebarSections.sections.map((s) => to(s.id, s.name)), to(null, home)].filter((entry) => entry.id !== (at ?? "home"));
    return {
      type: "submenu",
      id: "move",
      label: "Move to",
      icon: "folder",
      items: [
        ...targets,
        ...(targets.length ? [{ type: "separator" } as const] : []),
        { id: "new-section", label: "New section…", icon: "plus", onselect: () => (sidebarSections.dialog = { kind: "new", roomId: row.id }) },
      ],
    };
  }

  /** A section's Sort, as Slack's section menu has it; dragging a row sets Custom order. */
  function sortMenu(key: SectionKey): MenuEntry {
    const pick = (sort: SectionSort, label: string): MenuEntry => ({
      type: "radio",
      id: `sort-${sort}`,
      label,
      group: `sort-${key}`,
      checked: sidebarSections.sortOf(key) === sort,
      ...(sort === "custom" ? { detail: "Drag to reorder" } : {}),
      onselect: () => sidebarSections.setSort(key, sort),
    });
    return { type: "submenu", id: "sort", label: "Sort", icon: "sort", items: [pick("name", "Alphabetically"), pick("recent", "By recent activity"), pick("custom", "Custom order")] };
  }

  /** Drops a dragged row before or after `target` in section `key`, whose rows as drawn are `rows`. */
  function dropRow(id: string, key: SectionKey, rows: readonly ConversationSummary[], target: string, after: boolean): void {
    if (id === target) return;
    const rest = rows.map((r) => r.id).filter((r) => r !== id);
    const before = after ? (rest[rest.indexOf(target) + 1] ?? null) : target;
    sidebarSections.place(id, key, rest, before);
  }

  /** Drops a dragged custom section before or after section `target`. */
  function dropSection(id: string, target: SectionId, after: boolean): void {
    if (id === target) return;
    const rest = sidebarSections.sections.map((s) => s.id).filter((s) => s !== id);
    const before = after ? (rest[rest.indexOf(target) + 1] ?? null) : target;
    sidebarSections.moveSection(id as SectionId, before);
  }

  function soloMenu(row: ConversationSummary): MenuEntry[] {
    const rename: MenuEntry = { id: "rename", label: "Rename room", icon: "edit", disabled: !!row.closedAt, onselect: () => renameDialog.open(row.id, row.name, "solo") };
    return [...rowMenu(row), { type: "separator" }, rename, { type: "separator" }, ...roomActions(row.id)];
  }

  function channelMenu(row: ConversationSummary): MenuEntry[] {
    return [
      ...rowMenu(row),
      { type: "separator" },
      { id: "rename", label: "Rename channel", icon: "edit", onselect: () => renameDialog.open(row.id, row.name) },
      emojiItem(row.emoji, (anchor) => pickChannelEmoji(row, anchor)),
      moveMenu(row, "Channels"),
      { type: "separator" },
      ...roomActions(row.id),
    ];
  }

  /** A section menu's Mark all as read, which reads every unread room in the section, as Slack's does. */
  function readAllItem(rows: readonly ConversationSummary[]): MenuEntry {
    const unread = rows.filter(isUnread);
    return { id: "read-all", label: "Mark all as read", icon: "check", disabled: !unread.length, onselect: () => void markAllRead(unread) };
  }

  /** The section whose Add channel list is open, where every channel shows checked when it sits in that section, as in Slack's. */
  let addTo = $state<SectionId | null>(null);
  let addOpen = $state(false);
  let addAnchor = $state<Anchor | null>(null);
  const addItems = $derived<PickerItem[]>(
    rooms.channels.map((row) => {
      const at = sidebarSections.sectionOf(row.id);
      const name = at && at !== addTo ? sidebarSections.section(at)?.name : undefined;
      return { id: row.id, label: row.name, icon: "hash", ...(name ? { detail: `In ${name}` } : {}) };
    }),
  );
  const addValue = $derived(addTo ? rooms.channels.filter((row) => sidebarSections.sectionOf(row.id) === addTo).map((row) => row.id) : []);

  /** A section menu's Add channel, as Slack's: a new channel made in the section, or existing channels checked in and out of it. */
  function addChannelMenu(id: SectionId): MenuEntry {
    return {
      type: "submenu",
      id: "add-channel",
      label: "Add channel",
      icon: "plus",
      items: [
        { id: "new-channel", label: "New channel…", icon: "hash", onselect: () => router.navigate(hrefFor("messages", ["new"], { kind: "channel", section: id })) },
        { id: "existing-channels", label: "Existing channels…", icon: "folder", onselect: () => ((addTo = id), (addAnchor = menu?.anchor ?? null), (addOpen = true)) },
      ],
    };
  }

  function sectionMenu(id: SectionId): MenuEntry[] {
    const section = sidebarSections.section(id);
    return [
      addChannelMenu(id),
      { type: "separator" },
      readAllItem(rowsOf(id)),
      { type: "separator" },
      sortMenu(id),
      { id: "rename", label: "Rename section", icon: "edit", onselect: () => (sidebarSections.dialog = { kind: "rename", id }) },
      ...(section ? [emojiItem(section.emoji, (anchor) => pickSectionEmoji(section, anchor))] : []),
      {
        id: "delete",
        label: "Delete section",
        icon: "trash",
        tone: "danger",
        onselect: () => (rowsOf(id).length ? (sidebarSections.dialog = { kind: "delete", id }) : sidebarSections.remove(id)),
      },
    ];
  }
</script>

{#snippet more(key: string, label: string, items: () => MenuEntry[])}
  <IconButton icon="more" {label} size="xs" aria-haspopup="menu" aria-expanded={menu?.key === key} onclick={(e) => openMenu(key, e.currentTarget, items())} />
{/snippet}

{#snippet channelRow(row: ConversationSummary)}
  <SidebarRow
    href={conversationHref(row.id)}
    label={row.name}
    icon="hash"
    emoji={row.emoji}
    onicon={(anchor) => pickChannelEmoji(row, anchor)}
    selected={current === row.id}
    unread={rowUnread(row).unread}
    fresh={rowUnread(row).fresh}
    muted={row.muted}
    working={names(row)}
    draft={hasDraft(row)}
    oncontextmenu={(e) => contextMenu(e, row.id, channelMenu(row))}
    onshown={(shown) => shown && sidebarRowShown(row.id)}
  >
    {#snippet actions()}{@render more(row.id, `${row.name} options`, () => channelMenu(row))}{/snippet}
  </SidebarRow>
{/snippet}

{#snippet soloRow(row: ConversationSummary, icon: string)}
  <SidebarRow
    href={conversationHref(row.id)}
    label={row.name}
    title={row.agenda ? `${row.name}: ${row.agenda}` : row.name}
    {icon}
    selected={current === row.id}
    unread={rowUnread(row).unread}
    fresh={rowUnread(row).fresh}
    muted={row.muted}
    working={names(row)}
    draft={hasDraft(row)}
    oncontextmenu={(e) => contextMenu(e, row.id, soloMenu(row))}
    onshown={(shown) => shown && sidebarRowShown(row.id)}
  >
    {#snippet actions()}{@render more(row.id, `${row.name} options`, () => soloMenu(row))}{/snippet}
  </SidebarRow>
{/snippet}

{#snippet dmRow(row: ConversationSummary)}
  <SidebarRow
    href={conversationHref(row.id)}
    label={row.name}
    title={row.preview ? `${row.name}: ${row.preview}` : row.name}
    selected={current === row.id}
    unread={rowUnread(row).unread}
    fresh={rowUnread(row).fresh}
    muted={row.muted}
    working={names(row)}
    draft={hasDraft(row)}
    oncontextmenu={(e) => contextMenu(e, row.id, dmMenu(row))}
    onshown={(shown) => shown && sidebarRowShown(row.id)}
  >
    {#snippet actions()}{@render more(row.id, `${row.name} options`, () => dmMenu(row))}{/snippet}
    {#snippet leading()}
      <Avatar name={row.name} kind="agent" seed={row.agent ?? row.id} size={20} status={row.status === "working" ? "online" : row.status === "failed" ? "busy" : null} />
    {/snippet}
    {#snippet tag()}
      {@const agent = row.agent ? agents.byId(row.agent) : undefined}
      {#if agent}<HostBadge {agent} self={me.value?.host} />{/if}
    {/snippet}
  </SidebarRow>
{/snippet}

{#snippet slot(row: ConversationSummary, key: SectionKey, rows: readonly ConversationSummary[])}
  <div
    class="slot"
    use:dragSource={{ type: row.kind === "dm" ? "dm" : "channel", id: row.id }}
    use:dropZone={{ types: roomTypes(key), edges: roomTypes(key), ondrop: (d) => dropRow(d.id, key, rows, row.id, d.after) }}
  >
    {#if row.kind === "dm"}{@render dmRow(row)}{:else}{@render channelRow(row)}{/if}
  </div>
{/snippet}

<SidebarFrame title="Messages" root="messages" label="Conversations" state={sidebar.state} loadingText="Loading your sidebar…" offlineText="Offline · Showing saved conversations.">
  {#snippet actions()}
    <IconButton icon="edit" label="New message" size="sm" onclick={() => router.navigate(hrefFor("messages", ["new"], { kind: "dm" }))} />
  {/snippet}

  <div class="rows">
    <SidebarRow href={laterHref()} label="Saved" icon="bookmark" selected={router.messagesView === "saved"}>
      {#snippet trailing()}
        {#if later.open}<span class="count" title="{later.open} in progress">{later.open}</span>{/if}
        {#if later.due}<Badge value={later.due} tone="danger" title="{later.due} due" />{/if}
      {/snippet}
    </SidebarRow>
    <SidebarRow href={draftsHref()} label="Drafts" icon="edit" selected={router.messagesView === "drafts"}>
      {#snippet trailing()}
        {#if drafts.byKey.size}<span class="count" title="{drafts.byKey.size} unsent">{drafts.byKey.size}</span>{/if}
      {/snippet}
    </SidebarRow>
    <SidebarRow href={forYouHref()} label="For you" icon="inbox" selected={forYouSelected} unread={sidebar.data.forYou} />
    <SidebarRow href={wikiHref()} label="Wiki" icon="file" selected={router.messagesView === "wiki"} />
    <SidebarRow href={unreadsHref()} label="All unreads" icon="messages" selected={router.messagesView === "unreads"} fresh={unreadRooms().length > 0} />
  </div>

  {#if starred.length}
    <SidebarSection id="starred" label="Starred" folded={folded("starred")} ontoggle={() => sidebarSections.toggle("starred")}>
      {#each shown(starred, "starred") as row (row.id)}
        {#if row.kind === "dm"}{@render dmRow(row)}{:else if row.kind === "channel"}{@render channelRow(row)}{:else}{@render soloRow(row, row.closedAt ? "check" : "users")}{/if}
      {/each}
    </SidebarSection>
  {/if}

  <SidebarSection id="solo" label="Solo" folded={folded("solo")} ontoggle={() => sidebarSections.toggle("solo")} empty="Group chats with agents around one agenda." isEmpty={!solo.open.length && !solo.done.length} emptyAction={{ label: "New Solo room", onclick: newSolo }}>
    {#snippet actions()}<IconButton icon="plus" label="New Solo room" size="xs" onclick={newSolo} />{/snippet}
    {#each shown(solo.open, "solo") as row (row.id)}{@render soloRow(row, "users")}{/each}
    {#if folded("solo")}
      {#each shown(solo.done, "solo") as row (row.id)}{@render soloRow(row, "check")}{/each}
    {:else if solo.done.length}
      <SidebarSection id="done" label="Done" count={solo.done.length} folded={!sidebar.doneOpen} ontoggle={() => (sidebar.doneOpen = !sidebar.doneOpen)}>
        <div class="done" data-group="done">
          {#each sidebar.doneOpen ? solo.done : solo.done.filter((row) => row.id === current) as row (row.id)}{@render soloRow(row, "check")}{/each}
        </div>
      </SidebarSection>
    {/if}
  </SidebarSection>

  {#each groups.sections as { section, rows } (section.id)}
    <div
      class="drop"
      data-section-id={section.id}
      role="group"
      use:dragSource={{ type: SECTION_DRAG_TYPE, id: section.id, handle: "[data-fold]" }}
      use:dropZone={{
        types: [...roomTypes(section.id), SECTION_DRAG_TYPE],
        edges: [SECTION_DRAG_TYPE],
        ondrop: (d) => (d.type === SECTION_DRAG_TYPE ? dropSection(d.id, section.id, d.after) : sidebarSections.move(d.id, section.id)),
      }}
    >
      <SidebarSection id={section.id} label={section.name} emoji={section.emoji} onicon={(anchor) => pickSectionEmoji(section, anchor)} folded={folded(section.id)} ontoggle={() => sidebarSections.toggle(section.id)} empty="Drag a channel or DM here." isEmpty={!rows.length}>
        {#snippet actions()}{@render more(section.id, `${section.name} options`, () => sectionMenu(section.id))}{/snippet}
        {#each shown(rows, section.id) as row (row.id)}{@render slot(row, section.id, rows)}{/each}
      </SidebarSection>
    </div>
  {/each}

  <div class="drop" data-section-id="channels" use:dropZone={{ types: roomTypes("channels"), ondrop: (d) => sidebarSections.move(d.id, null) }}>
    <SidebarSection id="channels" label="Channels" folded={folded("channels")} ontoggle={() => sidebarSections.toggle("channels")} empty="No channels yet." isEmpty={!sidebar.data.channels.length} emptyAction={{ label: "Create channel", onclick: newChannel }}>
      {#snippet actions()}
        {@render more("channels", "Channels options", () => [
          readAllItem(groups.channels),
          { type: "separator" },
          sortMenu("channels"),
          { id: "new-section", label: "New section", icon: "plus", onselect: () => (sidebarSections.dialog = { kind: "new" }) },
          { id: "archived", label: "Archived channels", icon: "archive", onselect: () => ((archivedAnchor = menu?.anchor ?? null), (archivedOpen = true)) },
        ])}
        <IconButton icon="plus" label="Create channel" size="xs" onclick={newChannel} />
      {/snippet}
      {#each shown(groups.channels, "channels") as row (row.id)}{@render slot(row, "channels", groups.channels)}{/each}
    </SidebarSection>
  </div>

  <div class="drop" data-section-id="dms" use:dropZone={{ types: roomTypes("dms"), ondrop: (d) => sidebarSections.move(d.id, null) }}>
    <SidebarSection id="dms" label="Direct messages" folded={folded("dms")} ontoggle={() => sidebarSections.toggle("dms")}>
      {#snippet actions()}
        {@render more("dms", "Direct messages options", () => [
          readAllItem(groups.dms),
          { type: "separator" },
          sortMenu("dms"),
          { id: "new-section", label: "New section", icon: "plus", onselect: () => (sidebarSections.dialog = { kind: "new" }) },
        ])}
        <IconButton icon="plus" label="New message" size="xs" onclick={() => router.navigate(hrefFor("messages", ["new"], { kind: "dm" }))} />
      {/snippet}
      {#each shown(groups.dms, "dms") as row (row.id)}{@render slot(row, "dms", groups.dms)}{/each}
    </SidebarSection>
  </div>
</SidebarFrame>

<Menu open={menu !== null} anchor={menu?.anchor} items={menu?.items ?? []} onclose={() => (menu = null)} />
<SectionDialog {rowsOf} />
<Popover bind:open={() => iconPick !== null, (on) => !on && (iconPick = null)} anchor={iconPick?.anchor} placement="bottom-start" label={iconPick?.label} padding={0} radius="row">
  {#if iconPick}
    {@const pick = iconPick}
    <EmojiPicker
      selected={(e) => e === pick.emoji}
      onpick={(emoji) => (pick.set(emoji), (iconPick = null))}
      onremove={pick.emoji ? () => (pick.set(null), (iconPick = null)) : undefined}
    />
  {/if}
</Popover>
<Picker
  bind:open={archivedOpen}
  anchor={archivedAnchor}
  items={archivedItems}
  searchable
  label="Archived channels"
  placeholder="Find an archived channel"
  emptyText={archivedRooms.loading ? "Loading archived channels" : "No archived channels"}
  width={320}
  onselect={(id) => router.openConversation(id)}
/>
<Picker
  bind:open={addOpen}
  anchor={addAnchor}
  items={addItems}
  value={addValue}
  multiple
  searchable
  label="Add channels to {(addTo && sidebarSections.section(addTo)?.name) || 'section'}"
  placeholder="Find a channel"
  emptyText="No channels"
  width={320}
  onselect={(id) => addTo && sidebarSections.move(id, sidebarSections.sectionOf(id) === addTo ? null : addTo)}
  onsubmit={() => (addOpen = false)}
/>

<style>
  .rows,
  .done {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .done {
    opacity: 0.8;
  }
  .count {
    color: var(--text-metadata);
    font: var(--text-caption);
    font-variant-numeric: tabular-nums;
  }
  .drop {
    border-radius: var(--radius-row);
    transition: background-color var(--duration-fast) var(--ease-standard);
  }
  .drop:global([data-drop=""]) {
    background: var(--affordance-sidebar-hover);
    box-shadow: inset 0 0 0 2px var(--affordance-accent-prominent);
  }
  .drop,
  .slot {
    position: relative;
  }
  .drop:global([data-drop="before"])::before,
  .drop:global([data-drop="after"])::after,
  .slot:global([data-drop="before"])::before,
  .slot:global([data-drop="after"])::after {
    content: "";
    position: absolute;
    inset-inline: 4px;
    height: 2px;
    border-radius: 1px;
    background: var(--affordance-accent-prominent);
    pointer-events: none;
  }
  .drop::before,
  .slot::before {
    top: -2px;
  }
  .drop::after,
  .slot::after {
    bottom: -2px;
  }
</style>
