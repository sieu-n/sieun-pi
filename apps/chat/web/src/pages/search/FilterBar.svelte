<script lang="ts">
  import type { Snippet } from "svelte";
  import { agents, conversations, me } from "$lib/api";
  import Avatar from "$lib/ui/Avatar.svelte";
  import Button from "$lib/ui/Button.svelte";
  import Chip from "$lib/ui/Chip.svelte";
  import Field from "$lib/ui/Field.svelte";
  import Input from "$lib/ui/Input.svelte";
  import Menu from "$lib/ui/Menu.svelte";
  import Picker from "$lib/ui/Picker.svelte";
  import Popover from "$lib/ui/Popover.svelte";
  import type { MenuEntry } from "$lib/ui/menu";
  import type { PickerItem } from "$lib/ui/types";
  import { dateLabel, dateRanges, MARKS, MENU_PLACES, ROW_PLACES, toggleFrom, toggleMark, togglePlace, withoutMenuPlaces, type Filters } from "./filters";
  import { channelName, IN_ROWS, inChannels } from "./in-channels";

  /**
   * The search filters under the Cmd K field and on the full results page, so both filter the same way: a toggle pill for Channels and one
   * for DMs, the two places a search looks in unless he says otherwise (owner p284, msg mx28sns5: "i usually only want to search from
   * either DM or Channel"), then the From, In, Date and Has chips with their dropdowns, then one chip whose menu holds the other places,
   * as the "More filters" control at the end of Slack's row holds its rarer ones. The row is one toolbar stop: Tab enters it, arrows move
   * between pills and chips, Enter or Space toggles a pill or opens a chip's dropdown, and Esc closes the dropdown and leaves the dialog
   * open (the dropdown's Popover takes the key first).
   */
  type Props = { filters: Filters; onchange: (next: Filters) => void; now: Date; trailing?: Snippet };
  let { filters, onchange, now, trailing }: Props = $props();

  type Open = "from" | "in" | "date" | "range" | "has" | "more" | undefined;
  let open = $state<Open>();
  let fromChip = $state<HTMLSpanElement>();
  let inChip = $state<HTMLSpanElement>();
  let dateChip = $state<HTMLSpanElement>();
  const toggle = (name: Exclude<Open, undefined>) => (open = open === name ? undefined : name);
  const set = (name: Exclude<Open, undefined>, on: boolean) => {
    if (on) open = name;
    else if (open === name) open = undefined;
  };

  const owner = $derived(me.value?.owner);
  type Who = { id: string; name: string; kind: "person" | "agent" | "group" };
  function who(id: string): Who {
    if (id === "owner") return { id, name: owner?.name ?? "You", kind: "person" };
    if (id === "agents") return { id, name: "Any agent", kind: "group" };
    return { id, name: agents.byId(id)?.name ?? id, kind: "agent" };
  }
  const picked = $derived(filters.from.map(who));
  /** "From: You, agent factory" names up to two picks, as Slack's chip does, and "+2" counts the rest; the chip ellipsizes a long pair. */
  const fromLabel = $derived(
    picked.length ? `From: ${picked.slice(0, 2).map(one => one.name).join(", ")}${picked.length > 2 ? ` +${picked.length - 2}` : ""}` : "From",
  );
  const fromItems = $derived<PickerItem[]>([
    { id: "owner", label: owner?.name ?? "You", detail: owner && owner.name !== "You" ? "You" : undefined, avatar: { name: owner?.name ?? "You", kind: "person", seed: "owner" }, keywords: ["me", "owner"] },
    { id: "agents", label: "Any agent", detail: "Everyone but you", icon: "robot" },
    // Archived agents stay searchable, after the live ones, as Slack keeps archived channels searchable.
    ...[...agents.list]
      .sort((a, b) => Number(!!a.archived) - Number(!!b.archived))
      .map(agent => ({ id: agent.id, label: agent.name, group: agent.archived ? "Archived agents" : "Agents", avatar: { name: agent.name, kind: "agent" as const, seed: agent.id } })),
  ]);

  const inConversation = $derived(filters.in ? conversations.byId(filters.in) : undefined);
  const inName = $derived(inConversation ? (inConversation.kind === "channel" ? `#${inConversation.name.replace(/^#/, "")}` : inConversation.name) : filters.in);
  /** Channels only (owner p285: "In should be channels only"), each as its sidebar row reads: the hash or the channel's emoji, then the name. */
  const inItems = $derived<PickerItem[]>([
    { id: "", label: "Anywhere", icon: "search", pinned: true },
    ...inChannels(conversations.list).map(c => ({
      id: c.id,
      label: channelName(c),
      group: c.archived ? "Archived channels" : "Channels",
      ...(c.emoji ? { glyph: c.emoji } : { icon: "hash" }),
      keywords: [`#${channelName(c)}`],
    })),
  ]);

  let hasChip = $state<HTMLSpanElement>();
  const marked = $derived(MARKS.filter(mark => filters.has.includes(mark.id)));
  const hasLabel = $derived(marked.length ? `${marked[0]!.short}${marked.length > 1 ? ` +${marked.length - 1}` : ""}` : "Has");
  const hasItems = $derived<MenuEntry[]>(
    MARKS.map(mark => ({ type: "checkbox" as const, id: mark.id, label: mark.label, detail: mark.typed, checked: filters.has.includes(mark.id), onselect: () => onchange(toggleMark(filters, mark.id)) })),
  );

  /** The places with no pill of their own, as checkboxes in the menu of the row's last chip; the chip names the ones that are lit. */
  let moreChip = $state<HTMLSpanElement>();
  const others = $derived(MENU_PLACES.filter(place => filters.place.includes(place.id)));
  const moreLabel = $derived(others.length ? `${others[0]!.label}${others.length > 1 ? ` +${others.length - 1}` : ""}` : "More");
  const moreItems = $derived<MenuEntry[]>([
    { type: "label", label: "Search in" },
    ...MENU_PLACES.map(place => ({ type: "checkbox" as const, id: place.id, label: place.label, detail: place.detail, checked: filters.place.includes(place.id), onselect: () => onchange(togglePlace(filters, place.id)) })),
  ]);

  const ranges = $derived(dateRanges(now));
  const dateText = $derived(dateLabel(filters, now));
  const custom = $derived(!!dateText && !ranges.some(r => r.id !== "any" && r.after === filters.after && r.before === filters.before));
  const dateItems = $derived<MenuEntry[]>([
    ...ranges.map(range => ({
      type: "radio" as const, id: range.id, group: "date", label: range.label,
      checked: range.id === "any" ? !dateText : range.after === filters.after && range.before === filters.before,
      onselect: () => onchange({ ...filters, after: range.after, before: range.before }),
    })),
    { type: "separator" },
    { type: "radio", id: "custom", group: "date", label: "Custom range…", checked: custom, keepOpen: true, onselect: openRange },
  ]);

  let rangeAfter = $state("");
  let rangeBefore = $state("");
  const rangeBad = $derived(!!rangeAfter && !!rangeBefore && rangeBefore <= rangeAfter);
  function openRange() {
    rangeAfter = filters.after ?? "";
    rangeBefore = filters.before ?? "";
    // The range form gives focus back to what held it when it opened, so that is the Date chip and not the menu row about to go.
    dateChip?.querySelector("button")?.focus();
    open = "range";
  }
  function applyRange(e: SubmitEvent) {
    e.preventDefault();
    if (rangeBad) return;
    onchange({ ...filters, after: rangeAfter || undefined, before: rangeBefore || undefined });
    open = undefined;
  }

  // One tab stop for the row, as a toolbar: the last focused button keeps tabindex 0 and the arrows move between buttons.
  let bar = $state<HTMLDivElement>();
  const buttons = () => (bar ? [...bar.querySelectorAll<HTMLButtonElement>(":scope > .chips button")] : []);
  $effect(() => {
    void filters;
    void trailing;
    const list = buttons();
    if (!list.length) return;
    const current = list.find(b => b.tabIndex === 0) ?? list[0]!;
    for (const b of list) b.tabIndex = b === current ? 0 : -1;
  });
  function onfocusin(e: FocusEvent) {
    const list = buttons();
    if (!list.includes(e.target as HTMLButtonElement)) return;
    for (const b of list) b.tabIndex = b === e.target ? 0 : -1;
  }
  function onkeydown(e: KeyboardEvent) {
    const list = buttons();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    const next = step ? list[(at + step + list.length) % list.length] : e.key === "Home" ? list[0] : e.key === "End" ? list.at(-1) : undefined;
    if (!next) return;
    e.preventDefault();
    next.focus();
  }
</script>

<div class="bar" role="toolbar" tabindex="-1" aria-label="Search filters" aria-orientation="horizontal" data-search-filters bind:this={bar} {onfocusin} {onkeydown}>
  <div class="chips">
    <span class="places" role="group" aria-label="Places" data-search-places>
      {#each ROW_PLACES as place (place.id)}
        <Chip icon={place.icon} label={place.label} selected={filters.place.includes(place.id)} onclick={() => onchange(togglePlace(filters, place.id))} />
      {/each}
    </span>
    <span class="pickers">
      <Chip
        bind:element={fromChip}
        selected={!!picked.length}
        popup={{ kind: "dialog", open: open === "from" }}
        onclick={() => toggle("from")}
        onremove={picked.length ? () => onchange({ ...filters, from: [] }) : undefined}
        removeLabel="Remove the From filter"
      >
        {#if picked.length}
          <span class="faces" aria-hidden="true">
            {#each picked.slice(0, 3) as one (one.id)}
              <Avatar name={one.name} kind={one.kind === "person" ? "person" : "agent"} seed={one.id} size={16} ring />
            {/each}
          </span>
        {/if}
        <span class="value" data-chip="from">{fromLabel}</span>
      </Chip>
      <Chip
        bind:element={inChip}
        selected={!!filters.in}
        popup={{ kind: "dialog", open: open === "in" }}
        onclick={() => toggle("in")}
        onremove={filters.in ? () => onchange({ ...filters, in: undefined }) : undefined}
        removeLabel="Remove the In filter"
      >
        <span class="value" data-chip="in">{filters.in ? `In: ${inName}` : "In"}</span>
      </Chip>
      <Chip
        bind:element={dateChip}
        selected={!!dateText}
        popup={{ kind: "menu", open: open === "date" || open === "range" }}
        onclick={() => toggle("date")}
        onremove={dateText ? () => onchange({ ...filters, after: undefined, before: undefined }) : undefined}
        removeLabel="Remove the Date filter"
      >
        <span class="value" data-chip="date">{dateText ?? "Date"}</span>
      </Chip>
      <Chip
        bind:element={hasChip}
        selected={!!marked.length}
        popup={{ kind: "menu", open: open === "has" }}
        onclick={() => toggle("has")}
        onremove={marked.length ? () => onchange({ ...filters, has: [] }) : undefined}
        removeLabel="Remove the Has filter"
      >
        <span class="value" data-chip="has">{hasLabel}</span>
      </Chip>
      <Chip
        bind:element={moreChip}
        selected={!!others.length}
        popup={{ kind: "menu", open: open === "more" }}
        onclick={() => toggle("more")}
        onremove={others.length ? () => onchange(withoutMenuPlaces(filters)) : undefined}
        removeLabel="Remove the More filter"
      >
        <span class="value" data-chip="more">{moreLabel}</span>
      </Chip>
    </span>
  </div>
  {#if trailing}<div class="trailing">{@render trailing()}</div>{/if}
</div>

<Picker
  bind:open={() => open === "from", on => set("from", on)}
  anchor={fromChip}
  items={fromItems}
  value={[...filters.from]}
  multiple
  searchable
  label="From"
  placeholder="Find a person or agent"
  onselect={id => onchange(toggleFrom(filters, id))}
/>
<Picker
  bind:open={() => open === "in", on => set("in", on)}
  anchor={inChip}
  items={inItems}
  value={filters.in ?? ""}
  searchable
  label="In"
  placeholder="Find a channel"
  showAll={{ noun: "channels", limit: IN_ROWS }}
  onselect={id => onchange({ ...filters, in: id || undefined })}
/>
<Menu bind:open={() => open === "date", on => set("date", on)} anchor={dateChip} items={dateItems} label="Date" />
<Menu bind:open={() => open === "has", on => set("has", on)} anchor={hasChip} items={hasItems} label="Has" />
<Menu bind:open={() => open === "more", on => set("more", on)} anchor={moreChip} items={moreItems} label="More places" />
<Popover bind:open={() => open === "range", on => set("range", on)} anchor={dateChip} surface="solid" width={280} padding={12} label="Custom date range">
  <form class="range" onsubmit={applyRange}>
    <Field label="On or after" id="search-range-after"><Input id="search-range-after" type="date" size="sm" bind:value={rangeAfter} max={rangeBefore || undefined} data-autofocus /></Field>
    <Field label="Before" id="search-range-before" error={rangeBad ? "Pick a day after the first one." : null}>
      <Input id="search-range-before" type="date" size="sm" bind:value={rangeBefore} min={rangeAfter || undefined} invalid={rangeBad} />
    </Field>
    <div class="range-actions">
      <Button variant="ghost" size="sm" onclick={() => (open = "date")}>Back</Button>
      <Button variant="primary" size="sm" type="submit" disabled={rangeBad || (!rangeAfter && !rangeBefore)}>Apply</Button>
    </div>
  </form>
</Popover>

<style>
  .bar {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  /* The place pills stay together, a little apart from the chips, and each chip wraps on its own: a lit chip that makes the row longer
     than the dialog drops to the next line alone and leaves the others beside the pills. */
  .chips {
    display: flex;
    flex: 1;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    min-width: 0;
  }
  .places {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin-right: 4px;
  }
  .pickers {
    display: contents;
  }
  .value {
    max-width: 16rem;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .faces {
    display: inline-flex;
  }
  .faces > :global(*:not(:first-child)) {
    margin-left: -5px;
  }
  .trailing {
    display: flex;
    flex: none;
    align-items: center;
  }
  .range {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .range-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }
</style>
