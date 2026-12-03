<script lang="ts">
  import type { Snippet } from "svelte";
  import Icon from "$lib/ui/Icon.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import TypingDots from "$lib/ui/TypingDots.svelte";
  import { seen } from "$lib/ui/seen";

  type Props = {
    href: string;
    label: string;
    icon?: string;
    /** Replaces the icon, for example an Avatar for a DM. */
    leading?: Snippet;
    selected?: boolean;
    /** Count badge, for mentions of the owner and open todos. */
    unread?: number;
    /** New activity since the read mark: bold label and a dot when there is no count. */
    fresh?: boolean;
    /** A room the owner muted: dimmed label. */
    muted?: boolean;
    /** Agents working here now; non-empty shows typing dots, with the count after them when there is one. */
    working?: string[];
    title?: string;
    oncontextmenu?: (e: MouseEvent) => void;
    /** A hover button at the right end, such as the row's "..." menu; it takes the place of the badge or typing dots while it shows. */
    actions?: Snippet;
    /** Shown at the right end when the row has no typing dots, count or dot, such as a light count or a danger badge. */
    trailing?: Snippet;
    /** The room holds an unsent draft: a pencil shows at the right end, as in Slack. */
    draft?: boolean;
    /** Shown right after the label and always, such as the host badge of a DM whose agent runs on another box. */
    tag?: Snippet;
    /** The emoji the owner picked for the row, drawn in place of `icon`. */
    emoji?: string;
    /** Makes the icon spot a button that opens the emoji picker, as Notion's page icon does; the row's menu is the keyboard path. */
    onicon?: (anchor: HTMLElement) => void;
    /** Called as the row comes onto the screen and leaves it, such as a room's row, whose room then reads ahead (stores.svelte.ts `sidebarRowShown`). */
    onshown?: (shown: boolean) => void;
  };
  let { href, label, icon, leading, selected = false, unread = 0, fresh = false, muted = false, working = [], title, oncontextmenu, actions, trailing, tag, draft = false, emoji, onicon, onshown }: Props = $props();

  function pickIcon(e: MouseEvent): void {
    if (!onicon) return;
    e.preventDefault();
    e.stopPropagation();
    onicon(e.currentTarget as HTMLElement);
  }
  const workingLabel = $derived(working.length ? `${working.join(", ")} working in ${label}` : "");
</script>

{#snippet link()}
  <a
    {href}
    class="row"
    class:selected
    class:unread={fresh || unread > 0}
    class:muted
    aria-current={selected ? "page" : undefined}
    title={title ?? label}
    data-sidebar-row
    data-unread={fresh || unread > 0 || undefined}
    data-working={working.length > 0 || undefined}
    {oncontextmenu}
    use:seen={onshown}
  >
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions: the row's menu has Add emoji and Change emoji for the keyboard. -->
    <span class="lead" class:pick={!!onicon} title={onicon ? (emoji ? "Change emoji" : "Add emoji") : undefined} data-row-icon={onicon ? "" : undefined} onclick={pickIcon}>
      {#if leading}{@render leading()}{:else if emoji}<span class="emoji" aria-hidden="true">{emoji}</span>{:else if icon}<Icon name={icon} size={16} />{/if}
    </span>
    <span class="label">{label}</span>
    {#if tag}{@render tag()}{/if}
    <span class="trail">
      {#if draft}<span class="draft" title="Draft" data-draft><Icon name="edit" size={14} /></span>{/if}
      {#if working.length}
        <span class="working" title={workingLabel}><TypingDots label={workingLabel} size={3} /></span>
      {/if}
      {#if unread > 0}
        <Badge value={unread} title="{unread} unread" />
      {:else if fresh && !working.length}
        <Badge dot title="New activity" />
      {:else if trailing && !working.length}
        {@render trailing()}
      {/if}
    </span>
  </a>
{/snippet}

{#if actions}
  <div class="item" class:selected>
    {@render link()}
    <span class="actions">{@render actions()}</span>
  </div>
{:else}
  {@render link()}
{/if}

<style>
  .row {
    display: flex;
    align-items: center;
    gap: 6px;
    height: var(--size-row);
    padding: 0 8px;
    border-radius: var(--radius-row);
    color: var(--text-navigation);
    font: var(--text-body-sm);
    letter-spacing: var(--tracking-body-sm);
    text-decoration: none;
    transition: background-color var(--duration-fast) var(--ease-standard);
  }
  .row:hover {
    background: var(--affordance-sidebar-hover);
    color: var(--text-sidebar-hover);
  }
  .row.unread {
    color: var(--text-navigation-unread);
    font-weight: 500;
  }
  .row.muted:not(.unread) {
    color: var(--text-metadata);
  }
  .row.selected {
    background: var(--surface-sidebar-selected);
    color: var(--text-sidebar-selected);
  }
  .lead {
    display: inline-grid;
    place-items: center;
    width: 20px;
    height: 20px;
    flex: none;
    border-radius: var(--radius-icon-button);
  }
  .lead.pick:hover {
    background: var(--affordance-sidebar-hover);
    box-shadow: inset 0 0 0 1px var(--border-standard);
  }
  .emoji {
    font-family: "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif;
    font-size: 15px;
    line-height: 1;
  }
  .label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .trail {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .draft {
    display: inline-flex;
    color: var(--text-metadata);
  }
  .working {
    display: inline-flex;
    align-items: center;
    height: 16px;
    padding: 0 6px;
    border-radius: 9px 9px 9px 3px;
    background: var(--accent-4);
    color: var(--accent-link);
    /*
     * The dots hop with a transform, so each has a compositing layer, and a browser cannot tell where a moving layer ends: it gives what it
     * paints after one a layer too. On 11-30 that was 18.2 MB of pixels on a sidebar that does not scroll and 2.6 MB on the owner's in
     * Chromium, at 1512 x 945 and 2 device pixels a px. The bubble clips the dots, so the hop ends at its edge. `contain: paint` and
     * `content-visibility` do the same and draw the third dot 1 px to the right.
     */
    overflow: clip;
  }
  .working :global(i) {
    animation: hop 1.2s ease-in-out infinite;
  }
  :global(:root.typing) .working :global(i) {
    animation-play-state: paused;
  }
  .working :global(i:nth-child(2)) {
    animation-delay: 0.15s;
  }
  .working :global(i:nth-child(3)) {
    animation-delay: 0.3s;
  }
  @keyframes hop {
    0%,
    60%,
    100% {
      transform: translateY(0);
      opacity: 0.55;
    }
    30% {
      transform: translateY(-2px);
      opacity: 1;
    }
  }
  .selected .trail :global(.dot) {
    background: var(--text-sidebar-selected);
  }
  .selected .working {
    background: var(--surface-panel);
  }
  /* The hover button lies over the bubble. The row is its own stacking context and the bubble paints last in it, so nothing is painted over the dots' layers. */
  .item {
    position: relative;
    isolation: isolate;
  }
  .item .working {
    position: relative;
    z-index: 1;
  }
  .actions {
    position: absolute;
    top: 50%;
    right: 4px;
    display: inline-flex;
    transform: translateY(-50%);
    opacity: 0;
  }
  .item:hover .row:not(.selected),
  .item:has(.actions :global([aria-expanded="true"])) .row:not(.selected) {
    background: var(--affordance-sidebar-hover);
    color: var(--text-sidebar-hover);
  }
  .item:hover .row,
  .item:focus-within .row,
  .item:has(.actions :global([aria-expanded="true"])) .row {
    padding-right: 28px;
  }
  .item:hover .trail,
  .item:focus-within .trail,
  .item:has(.actions :global([aria-expanded="true"])) .trail {
    display: none;
  }
  .item:hover .actions,
  .item:focus-within .actions,
  .actions:has(:global([aria-expanded="true"])) {
    opacity: 1;
  }
  .item.selected .actions :global(.icon-btn) {
    color: var(--text-sidebar-selected);
  }
</style>
