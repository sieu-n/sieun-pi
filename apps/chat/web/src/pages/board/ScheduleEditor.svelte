<script lang="ts">
  import { Input, Select } from "$lib/ui";
  import { minutesValid, timeValid, type ScheduleFields } from "./duty-view";

  /** A duty's schedule as fields: daily at a time or every few minutes, and for a new duty a morning time the server picks. */
  let { fields = $bindable(), auto = false }: { fields: ScheduleFields; auto?: boolean } = $props();

  const repeats = $derived([
    ...(auto ? [{ value: "auto" as const, label: "Every morning" }] : []),
    { value: "daily" as const, label: "Every day at" },
    { value: "every" as const, label: "Every few minutes" },
  ]);
</script>

<div class="schedule">
  <Select label="Repeat" showLabel bind:value={fields.repeat} options={repeats} />
  {#if fields.repeat === "daily"}
    <Input type="time" aria-label="Time of day" bind:value={fields.at} invalid={!timeValid(fields.at)} />
  {:else if fields.repeat === "every"}
    <Input type="number" min="1" step="1" aria-label="Minutes between runs" bind:value={fields.minutes} invalid={!minutesValid(fields.minutes)}>
      {#snippet suffix()}<span class="unit t-caption">min</span>{/snippet}
    </Input>
  {/if}
</div>

<style>
  .schedule { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  /* A 12-hour locale draws "06:30 AM" with the clock icon, which 8.5rem cut to "06:30 AN". */
  .schedule :global(.input) { width: 9.5rem; }
  .unit { color: var(--text-subtle); }
</style>
