<script lang="ts">
  import { untrack, type Snippet } from "svelte";
  import Avatar from "./Avatar.svelte";
  import Dialog from "./Dialog.svelte";
  import Icon from "./Icon.svelte";
  import Popover from "./Popover.svelte";
  import SearchField from "./SearchField.svelte";
  import type { Anchor, Placement } from "./floating";
  import type { PickerItem } from "./types";
  import { composing } from "./keyboard";

  type Props = {
    open: boolean;
    anchor: Anchor | null | undefined;
    items: PickerItem[];
    /** Selected id, or ids when `multiple`. */
    value?: string | string[] | null;
    multiple?: boolean;
    /** Show the filter field; defaults to on when there are more than 7 items. */
    searchable?: boolean;
    placeholder?: string;
    emptyText?: string;
    width?: number;
    placement?: Placement;
    label?: string;
    onselect: (id: string, item: PickerItem) => void;
    /** A `multiple` list's done key: Enter on an empty search with a pick calls it, unless the arrows moved the highlight since. */
    onsubmit?: () => void;
    onclose?: () => void;
    /** Extra rows under the list, for example a "Custom model" field or an effort control. */
    footer?: Snippet<[{ query: string; close: () => void }]>;
    /** Rich content at the right of a row, such as usage meters and a state badge. It shows after `trailing`. */
    rowEnd?: Snippet<[PickerItem]>;
    /**
     * Typeahead mode for a text box that keeps the caret, such as the composer's @ list: the list filters by `query`,
     * shows no search field, never takes focus, and reads ArrowUp, ArrowDown, Enter and Tab from `keys`.
     */
    typeahead?: { query: string; keys: HTMLElement };
    /**
     * A long list: the dropdown shows its first `limit` rows, 10 unless given, and then "Show all N <noun>", which opens a popup that holds
     * every row and scrolls (owner rules c123 and c192). Typing finds among every row. A `pinned` item always shows and is not counted.
     */
    showAll?: { noun: string; limit?: number };
  };
  let {
    open = $bindable(),
    anchor,
    items,
    value = null,
    multiple = false,
    searchable,
    placeholder = "Search",
    emptyText = "No matches",
    width = 300,
    placement = "bottom-start",
    label = "Choose",
    onselect,
    onsubmit,
    onclose,
    footer,
    rowEnd,
    typeahead,
    showAll,
  }: Props = $props();

  let query = $state("");
  let active = $state(0);
  /** The arrows moved the highlight since the last pick or keystroke, so Enter picks that row instead of submitting. */
  let navigated = false;
  let listEl = $state<HTMLElement>();
  /** The Show all popup is open over the dropdown. It shares the dropdown's query, so what was typed there is what it lists in full. */
  let all = $state(false);
  let allListEl = $state<HTMLElement>();
  const listId = `pick-${Math.random().toString(36).slice(2, 8)}`;

  const showSearch = $derived(!typeahead && (searchable ?? items.length > 7));
  const selected = $derived(new Set(Array.isArray(value) ? value : value ? [value] : []));
  const filtered = $derived.by(() => {
    const q = (typeahead ? typeahead.query : query).trim().toLowerCase();
    if (!q) return items;
    return items.filter((i) => [i.label, i.detail ?? "", i.group ?? "", ...(i.keywords ?? [])].join(" ").toLowerCase().includes(q));
  });
  const limit = $derived(showAll && !typeahead ? (showAll.limit ?? 10) : Infinity);
  /** The rows "Show all N" counts and its popup lists. */
  const counted = $derived(showAll ? filtered.filter((i) => !i.pinned) : filtered);
  const more = $derived(counted.length > limit);
  /** The dropdown's rows: every pinned one, the first `limit` of the rest, and a picked row past those, so a pick always shows its check. */
  const shown = $derived.by(() => {
    if (!more) return filtered;
    const first = new Set(counted.slice(0, limit));
    return filtered.filter((i) => i.pinned || first.has(i) || selected.has(i.id));
  });
  /** The rows the keys walk: the popup's while it is open, else the dropdown's, whose Show all row is one step past its last row. */
  const front = $derived(all ? counted : shown);
  const steps = $derived(front.length + (more && !all ? 1 : 0));
  type Group = { name: string; items: { item: PickerItem; index: number }[] };
  function grouped(list: PickerItem[]): Group[] {
    const out: Group[] = [];
    list.forEach((item, index) => {
      const name = item.group ?? "";
      let g = out.find((x) => x.name === name);
      if (!g) out.push((g = { name, items: [] }));
      g.items.push({ item, index });
    });
    return out;
  }

  // Only an opening resets the query and the highlight: a pick in a `multiple` list changes `value` and must leave both as they are.
  $effect(() => {
    if (open)
      untrack(() => {
        query = "";
        navigated = false;
        all = false;
        const at = shown.findIndex((i) => selected.has(i.id));
        active = Math.max(0, at);
      });
  });
  $effect(() => {
    if (active >= steps) active = Math.max(0, steps - 1);
  });
  const itemKey = $derived(items.map((i) => i.id).join("\n"));
  $effect(() => {
    void itemKey;
    if (typeahead) active = 0;
  });
  $effect(() => {
    const keys = typeahead?.keys;
    if (!open || !keys) return;
    const onKeys = (e: KeyboardEvent) => {
      if (composing(e)) return;
      if (e.key === "Tab") {
        const item = front[active];
        if (item) {
          e.preventDefault();
          choose(item);
        }
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter") onKeydown(e);
    };
    keys.addEventListener("keydown", onKeys, true);
    return () => keys.removeEventListener("keydown", onKeys, true);
  });

  function close() {
    all = false;
    open = false;
    onclose?.();
  }
  function openAll() {
    all = true;
    active = 0;
    navigated = false;
  }
  /** A pick in a `multiple` list clears the search for the next name, as Slack's add dialog does; any other pick closes the list. */
  function choose(item: PickerItem) {
    if (item.disabled) return;
    onselect(item.id, item);
    if (!multiple) close();
    else if (!typeahead) {
      query = "";
      navigated = false;
    }
  }
  function onKeydown(e: KeyboardEvent) {
    if (composing(e)) return;
    // A search field's own Esc only clears its text, so the popup closes itself, and the words stay for the dropdown under it.
    if (all && e.key === "Escape") {
      e.preventDefault();
      all = false;
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = steps;
      if (!n) return;
      navigated = true;
      let next = active;
      for (let k = 0; k < n; k++) {
        next = (next + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
        if (!front[next]?.disabled) break;
      }
      active = next;
      (all ? allListEl : listEl)?.querySelector(`[data-index="${next}"]`)?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      if (more && !all && active === shown.length) {
        e.preventDefault();
        openAll();
        return;
      }
      if (onsubmit && !navigated && !query.trim() && selected.size) {
        e.preventDefault();
        onsubmit();
        return;
      }
      const item = front[active];
      if (item) {
        e.preventDefault();
        choose(item);
      }
    }
  }
</script>

{#snippet field(prefix: string, live: boolean)}
  <div class="search"><SearchField bind:value={query} {placeholder} label={placeholder} oninput={() => {
      active = 0;
      navigated = false;
    }} data-autofocus aria-controls={prefix} aria-activedescendant={live && active < steps ? `${prefix}-${active}` : undefined} /></div>
{/snippet}

{#snippet rows(list: PickerItem[], prefix: string, live: boolean)}
  {#each grouped(list) as g (g.name)}
    {#if g.name}<div class="group" role="presentation">{g.name}</div>{/if}
    {#each g.items as { item, index } (item.id)}
      <button
        type="button"
        class="option"
        class:active={live && index === active}
        id="{prefix}-{index}"
        data-index={index}
        role="option"
        aria-selected={selected.has(item.id)}
        aria-disabled={item.disabled || undefined}
        tabindex="-1"
        onpointermove={() => (active = index)}
        onmousedown={(e) => multiple && showSearch && e.preventDefault()}
        onclick={() => choose(item)}
      >
        {#if item.avatar}
          <Avatar name={item.avatar.name} kind={item.avatar.kind ?? "agent"} seed={item.avatar.seed ?? item.id} src={item.avatar.src ?? null} size={20} />
        {:else if item.glyph}
          <span class="glyph" aria-hidden="true">{item.glyph}</span>
        {:else if item.icon}
          <Icon name={item.icon} size={18} />
        {/if}
        <span class="text">
          <span class="label">{item.label}</span>
          {#if item.detail}<span class="detail">{item.detail}</span>{/if}
        </span>
        {#if item.trailing}<span class="trailing">{item.trailing}</span>{/if}
        {#if rowEnd}<span class="row-end">{@render rowEnd(item)}</span>{/if}
        {#if selected.has(item.id)}<Icon name="check" size={16} />{/if}
      </button>
    {/each}
  {:else}
    <p class="empty">{emptyText}</p>
  {/each}
{/snippet}

<Popover bind:open {anchor} {placement} {width} maxHeight={showAll ? 560 : undefined} role="dialog" {label} onclose={close} padding={6} autofocus={!typeahead} class={all ? "picker-under" : ""}>
  <div class="picker" class:capped={!!showAll} onkeydown={onKeydown} onmousedown={(e) => typeahead && e.preventDefault()} role="presentation">
    {#if showSearch}{@render field(listId, !all)}{/if}
    <div class="list" id={listId} role="listbox" aria-multiselectable={multiple || undefined} bind:this={listEl} tabindex={showSearch ? -1 : 0}>
      {@render rows(shown, listId, !all)}
    </div>
    {#if showAll && more}
      <!-- Under the list and never inside its scroll, so the control shows without a scroll. A press leaves focus where it is, for the popup to give back. -->
      <div class="footer">
        <button
          type="button"
          class="option show-all"
          class:active={!all && active === shown.length}
          id="{listId}-{shown.length}"
          data-index={shown.length}
          aria-haspopup="dialog"
          tabindex="-1"
          onpointermove={() => (active = shown.length)}
          onmousedown={(e) => e.preventDefault()}
          onclick={openAll}
        >
          <Icon name="more" size={18} />
          <span class="text"><span class="label">Show all {counted.length} {showAll.noun}</span></span>
        </button>
      </div>
    {/if}
    {#if footer}<div class="footer">{@render footer({ query, close })}</div>{/if}
  </div>
</Popover>
{#if showAll}
  <Dialog bind:open={() => !!open && all, (on) => (all = on)} title="All {showAll.noun}" width={440}>
    <div class="picker full" onkeydown={onKeydown} role="presentation">
      {#if showSearch}{@render field(`${listId}-all`, true)}{/if}
      <div class="list" id="{listId}-all" role="listbox" aria-label="All {showAll.noun}" aria-multiselectable={multiple || undefined} bind:this={allListEl} tabindex={showSearch ? -1 : 0}>
        {@render rows(counted, `${listId}-all`, true)}
      </div>
    </div>
  </Dialog>
{/if}

<style>
  .picker {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: min(440px, var(--popover-available-height, 440px));
  }
  /* The dropdown stays in the page under its Show all popup, for Esc to come back to, and does not show beside it. The class is named
     twice so the rule wins over Popover's own `.popover.measured` whatever order the two style sheets load in. */
  :global(.popover.measured.picker-under.picker-under) {
    opacity: 0;
  }
  /* Room for the search field, 10 rows under a pinned row and a group heading, and the Show all row, so the list needs no scroll. */
  .picker.capped {
    max-height: min(548px, var(--popover-available-height, 548px));
  }
  /* The Show all popup keeps one height while a search shortens its list, and its rows' text lines up with the dialog's title. */
  .picker.full {
    max-height: none;
    margin: 0 -10px;
  }
  .full .list {
    height: 440px;
  }
  .search {
    padding: 2px 2px 4px;
  }
  .list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-height: 0;
    overflow-y: auto;
  }
  .group {
    padding: 8px 10px 4px;
    font: var(--text-caption);
    letter-spacing: var(--tracking-caption);
    color: var(--text-subtle);
  }
  .option {
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px;
    min-height: 32px;
    padding: 6px 10px;
    border: 0;
    border-radius: 12px;
    background: transparent;
    text-align: left;
    font: var(--text-body-sm);
    color: var(--text-standard);
  }
  .option :global(.icon) {
    color: var(--text-subtle);
    flex: none;
  }
  .option.active {
    background: var(--affordance-ghost-hover);
  }
  .show-all {
    width: 100%;
    color: var(--text-subtle);
  }
  .glyph {
    flex: none;
    width: 20px;
    font-family: "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif;
    font-size: 18px;
    line-height: 1;
    text-align: center;
  }
  .option[aria-disabled="true"] {
    opacity: 0.45;
    cursor: default;
  }
  .text {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
  }
  .label,
  .detail {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .detail {
    font: var(--text-caption);
    color: var(--text-metadata);
  }
  .trailing {
    flex: none;
    max-width: 40%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font: var(--text-mono);
    letter-spacing: var(--tracking-mono);
    color: var(--text-metadata);
  }
  .row-end {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 8px;
  }
  .empty {
    margin: 0;
    padding: 12px 10px;
    font: var(--text-caption);
    color: var(--text-metadata);
  }
  .footer {
    padding-top: 4px;
    border-top: 1px solid var(--border-standard);
  }
</style>
