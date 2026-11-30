<script lang="ts">
  import { api } from "$lib/api";
  import type { DutySchedule } from "$lib/api/shared/duty";
  import type { DutyCardRow } from "$lib/api/shared/duty-card";
  import { Button, EmptyState, Icon, ShowAllList, toast } from "$lib/ui";
  import DutyCard from "./DutyCard.svelte";
  import DutyDialog from "./DutyDialog.svelte";

  /** A chat's duties, on its board and on its agent page: one DutyCard each, Remove with Undo, and Add duty. */
  let { chatId, duties, onchange, now, focus = null }: { chatId: string; duties: DutyCardRow[]; onchange: (duties: DutyCardRow[]) => void; now: number; focus?: string | null } = $props();

  /** A long list shows 10 rows and then a Show all control (owner rule c123). */
  const ROWS_SHOWN = 10;
  /** How long a removed duty waits for Undo before the server deletes it with its runs. */
  const UNDO_MS = 6000;

  type Change = { action: "run" | "pause" | "resume" } | { action: "schedule"; schedule: DutySchedule };
  let busy = $state<{ id: string; action: Change["action"] } | null>(null);
  let opened = $state<string | null>(null);
  let allDuties = $state(false);
  let removed = $state<ReadonlySet<string>>(new Set());
  let editing = $state<DutyCardRow | null>(null);
  let dialogOpen = $state(false);

  const shown = $derived(duties.filter(duty => !removed.has(duty.duty.id)));

  $effect(() => {
    const at = focus ? shown.findIndex(duty => duty.duty.id === focus) : -1;
    if (at < 0) return;
    opened = focus;
    if (at >= ROWS_SHOWN) allDuties = true;
  });

  async function act(duty: DutyCardRow, change: Change) {
    busy = { id: duty.duty.id, action: change.action };
    try {
      onchange((await api.dutyAction(chatId, { duty: duty.duty.id, ...change })).duties);
      if (change.action === "run") toast.success(`Started a run of ${duty.duty.name}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The duty did not change.");
    } finally {
      busy = null;
    }
  }

  const without = (set: ReadonlySet<string>, id: string) => new Set([...set].filter(entry => entry !== id));

  /** Hides the duty at once and deletes it, runs and all, once the toast's Undo has gone unused. */
  function remove(duty: DutyCardRow) {
    const id = duty.duty.id;
    let undone = false;
    removed = new Set([...removed, id]);
    toast.show(`Removed ${duty.duty.name}`, { duration: UNDO_MS, action: { label: "Undo", run: () => { undone = true; removed = without(removed, id); } } });
    setTimeout(async () => {
      if (undone) return;
      try {
        onchange((await api.dutyAction(chatId, { action: "remove", duty: id })).duties);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : `Could not remove ${duty.duty.name}`);
      } finally {
        removed = without(removed, id);
      }
    }, UNDO_MS);
  }

  function edit(duty: DutyCardRow | null) {
    editing = duty;
    dialogOpen = true;
  }
</script>

{#if shown.length}
  <div class="duties">
    <ShowAllList items={shown} key={duty => duty.duty.id} noun="duties" limit={ROWS_SHOWN} bind:open={allDuties}>
      {#snippet row(duty: DutyCardRow)}
        {@const id = duty.duty.id}
        <li class="duty" data-board-id={id}>
          <DutyCard {chatId} row={duty} {now} open={opened === id} busy={busy?.id === id ? busy.action : null}
            ontoggle={open => { opened = open ? id : null; }}
            onrun={() => void act(duty, { action: "run" })}
            onswitch={on => void act(duty, { action: on ? "resume" : "pause" })}
            onschedule={schedule => void act(duty, { action: "schedule", schedule })}
            onedit={() => edit(duty)}
            onremove={() => remove(duty)} />
        </li>
      {/snippet}
    </ShowAllList>
    <button type="button" class="add t-body-sm" onclick={() => edit(null)}><Icon name="plus" size={14} />Add duty</button>
  </div>
{:else}
  <EmptyState size="sm" icon="clock" title="No duties yet">
    {#snippet action()}<Button size="sm" icon="plus" onclick={() => edit(null)}>Add duty</Button>{/snippet}
  </EmptyState>
{/if}

<DutyDialog bind:open={dialogOpen} {chatId} duty={editing} {onchange} />

<style>
  /* The one track is minmax(0, 1fr), so an open card cannot widen the list past the board. */
  .duties { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); }
  .duties :global(.show-all) { justify-self: start; }
  .add { justify-self: start; display: inline-flex; align-items: center; gap: var(--space-1); padding: var(--space-2) var(--space-2); border: 0; border-radius: var(--radius-row); background: none; color: var(--text-subtle); font: inherit; cursor: pointer; }
  .add:hover { background: var(--affordance-ghost-hover); color: var(--text-standard); }
</style>
