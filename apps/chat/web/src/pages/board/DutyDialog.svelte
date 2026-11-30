<script lang="ts">
  import { api } from "$lib/api";
  import type { DutyInput } from "$lib/api/shared/duty";
  import type { DutyCardRow } from "$lib/api/shared/duty-card";
  import { Button, Dialog, Field, Input, TextArea, toast } from "$lib/ui";
  import { fieldsSchedule, fieldsValid, sameSchedule, scheduleFields } from "./duty-view";
  import ScheduleEditor from "./ScheduleEditor.svelte";

  /** Add a duty or edit one: its name, its text, its schedule and its helper command. */
  type Props = { open: boolean; chatId: string; duty: DutyCardRow | null; onchange: (duties: DutyCardRow[]) => void };
  let { open = $bindable(), chatId, duty, onchange }: Props = $props();

  let name = $state("");
  let text = $state("");
  let helper = $state("");
  let fields = $state(scheduleFields(null));
  let saving = $state(false);

  $effect(() => {
    if (!open) return;
    name = duty?.duty.name ?? "";
    text = duty?.duty.text ?? "";
    helper = duty?.duty.helper ?? "";
    fields = scheduleFields(duty?.duty.schedule ?? null);
  });

  const schedule = $derived(fieldsValid(fields) ? fieldsSchedule(fields) : null);
  /**
   * The duty the fields spell, or null while the name or the text is empty or the schedule is not valid. An edit names the duty by its
   * id, so its name can change, and hands its firingCall back, which a `set` without one removes.
   */
  const input = $derived.by((): DutyInput | null => {
    if (!name.trim() || !text.trim() || !fieldsValid(fields)) return null;
    return {
      ...(duty ? { id: duty.duty.id } : {}), name: name.trim(), text: text.trim(), ...(schedule ? { schedule } : {}),
      ...(helper.trim() ? { helper: helper.trim() } : {}), ...(duty?.duty.firingCall ? { firingCall: duty.duty.firingCall } : {}),
    };
  });
  const dirty = $derived(duty
    ? name.trim() !== duty.duty.name || text.trim() !== duty.duty.text || helper.trim() !== (duty.duty.helper ?? "") || !sameSchedule(schedule, duty.duty.schedule)
    : name.trim() !== "" || text.trim() !== "" || helper.trim() !== "");
  const ready = $derived(input !== null && dirty);

  async function save() {
    if (!input || !ready || saving) return;
    saving = true;
    try {
      onchange((await api.dutyAction(chatId, { action: "set", duty: input })).duties);
      toast.success(duty ? `Saved ${input.name}` : `Added ${input.name}`);
      open = false;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The duty did not change.");
    } finally {
      saving = false;
    }
  }

  function keydown(event: KeyboardEvent) {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void save();
    }
  }
</script>

<Dialog bind:open {dirty} width={520} title={duty ? `Edit ${duty.duty.name}` : "New duty"}>
  <div class="fields" data-duty-dialog>
    <Field label="Name" id="duty-name">
      <Input id="duty-name" bind:value={name} onkeydown={keydown} data-autofocus />
    </Field>
    <Field label="Text" id="duty-text">
      <TextArea id="duty-text" bind:value={text} rows={4} maxRows={12} onkeydown={keydown} />
    </Field>
    <ScheduleEditor bind:fields auto={!duty} />
    <Field label="Helper" id="duty-helper" optional>
      <Input id="duty-helper" class="helper" bind:value={helper} onkeydown={keydown} spellcheck={false} autocapitalize="off" autocomplete="off" />
    </Field>
  </div>
  {#snippet actions()}
    <Button variant="outline" onclick={() => (open = false)}>Cancel</Button>
    <Button variant="primary" loading={saving} disabled={!ready} onclick={() => void save()}>{duty ? "Save" : "Add duty"}</Button>
  {/snippet}
</Dialog>

<style>
  .fields { display: grid; gap: var(--space-4); }
  .fields :global(.helper input) { font: var(--text-mono); letter-spacing: var(--tracking-mono); }
</style>
