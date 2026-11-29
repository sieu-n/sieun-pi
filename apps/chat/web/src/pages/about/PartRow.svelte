<script lang="ts">
  import { Badge, StatusDot, tooltip, type Status } from "$lib/ui";
  import { commitUrl } from "./about";

  /**
   * One line of the About page, the same for a part on a box and for a repo folder: its name, what it is for, its version, linked to its
   * commit when it has one, and its state. Only a fault takes color: the state's words turn red, and a version behind its newest gets a badge.
   */
  type Props = {
    id: string;
    name: string;
    purpose: string;
    /** No dot for a tool, a library or a folder, which have no process. */
    dot?: Status | null;
    /** The state in words, such as "Up since 4:40 PM". */
    state?: string;
    wrong?: boolean;
    version?: { label: string; sha: string | null; behind: number | null; newer: string | null } | null;
  };
  let { id, name, purpose, dot = null, state = "", wrong = false, version = null }: Props = $props();
</script>

<li class="part" data-part={id} data-wrong={wrong ? "" : undefined}>
  <span class="dot">{#if dot}<StatusDot status={dot} />{/if}</span>
  <span class="name" use:tooltip={id === name ? "" : id}>{name}</span>
  <span class="purpose" title={purpose}>{purpose}</span>
  <span class="version">
    {#if version?.newer}<Badge tone="warning" title="A newer version is out">{version.newer} out</Badge>{/if}
    {#if version?.behind}<Badge tone="warning" title="Commits on main that changed this part since its install">{version.behind} behind</Badge>{/if}
    {#if version?.sha}
      <a class="sha" href={commitUrl(version.sha)} target="_blank" rel="noreferrer" use:tooltip={version.sha}>{version.label}</a>
    {:else if version}
      <span class="number" title={version.label}>{version.label}</span>
    {/if}
  </span>
  <span class="state" class:wrong>{state}</span>
</li>

<style>
  .part {
    display: grid;
    grid-template-columns: 8px 12rem minmax(0, 1fr) 11rem 13rem;
    align-items: center;
    column-gap: var(--space-3);
    min-height: 40px;
    padding: 0 16px;
    font: var(--text-body-sm);
    white-space: nowrap;
  }
  .part + :global(.part) {
    border-top: 1px solid var(--border-standard);
  }
  .dot {
    display: inline-flex;
  }
  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--text-standard);
  }
  .purpose {
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--text-metadata);
  }
  .version {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--space-2);
    min-width: 0;
  }
  .sha,
  .number {
    font: 13px/1 var(--font-mono);
    font-variant-numeric: tabular-nums;
  }
  .sha {
    color: var(--text-message-link);
  }
  .number {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--text-subtle);
  }
  .state {
    overflow: hidden;
    text-overflow: ellipsis;
    text-align: right;
    color: var(--text-subtle);
    font-variant-numeric: tabular-nums;
  }
  .state.wrong {
    color: var(--text-danger);
  }
</style>
