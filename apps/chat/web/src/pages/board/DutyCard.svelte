<script lang="ts">
  import type { DutyRow, DutySchedule } from "$lib/api/shared/duty";
  import { Button, IconButton, IdChip, Menu, StatusDot, Switch, tooltip, type MenuEntry, type Status } from "$lib/ui";
  import { hrefFor } from "$lib/router.svelte";
  import { boardHref } from "./chips";
  import { cardTone, fieldsSchedule, fieldsValid, headline, lightRows, newest, sameSchedule, scheduleFields, valueText, type RunBar, type Tone } from "./duty-view";
  import ScheduleEditor from "./ScheduleEditor.svelte";
  import { nextLabel, scheduleLabel, whenLabel } from "./schedule";

  /**
   * One duty, wherever a duty shows. Closed, it is a dot in the worst light's colour, the name, the headline light and the schedule. Open,
   * it adds the duty's text, the lights table of the newest run (Light, Target, Last, and one bar per run for the last 7 runs), when that
   * run went and the job it started, and the schedule editor. Run now, the on and off switch, Edit and Remove sit on the closed row.
   */
  type Props = {
    chatId: string;
    row: DutyRow;
    now: number;
    open?: boolean;
    /** The action of this duty the server works on now. */
    busy?: "run" | "pause" | "resume" | "schedule" | null;
    onrun: () => void;
    onswitch: (on: boolean) => void;
    onschedule: (schedule: DutySchedule) => void;
    onedit: () => void;
    onremove: () => void;
  };
  let { chatId, row, now, open = $bindable(false), busy = null, onrun, onswitch, onschedule, onedit, onremove }: Props = $props();

  /** A text longer than this many characters opens folded to 4 lines, so the lights stay in view; vent's d2 goal was 3,700 on 11-23. */
  const TEXT_FOLD = 360;
  const DOT: Record<Tone, Status> = { green: "online", amber: "away", red: "busy", none: "offline" };
  const TONE_WORDS: Record<Tone, string> = { green: "green", amber: "amber", red: "red", none: "no reading" };

  const duty = $derived(row.duty);
  const paused = $derived(duty.status === "paused");
  const run = $derived(newest(row));
  const tone = $derived(cardTone(row));
  const first = $derived(headline(row));
  const lights = $derived(lightRows(row));
  const long = $derived(duty.text.length > TEXT_FOLD);
  let wholeText = $state(false);

  /** The fields follow the saved schedule by its value, so a row the socket sends again with the same schedule keeps a half-typed edit. */
  const saved = $derived(JSON.stringify(duty.schedule));
  let fields = $state(scheduleFields(null));
  $effect(() => { fields = scheduleFields(JSON.parse(saved) as DutySchedule); });
  const draft = $derived(fieldsValid(fields) ? fieldsSchedule(fields) : null);
  const scheduleChanged = $derived(draft !== null && !sameSchedule(draft, duty.schedule));

  let menuAnchor = $state<HTMLElement | null>(null);
  let menuOpen = $state(false);
  const menuItems: MenuEntry[] = [
    { id: "edit", label: "Edit…", icon: "edit", onselect: () => onedit() },
    { type: "separator" },
    { id: "remove", label: "Remove duty", icon: "trash", tone: "danger", onselect: () => onremove() },
  ];

  const barTip = (bar: RunBar) => `${whenLabel(bar.at, now)} · ${bar.value ?? TONE_WORDS.none}`;
  const barsLabel = (bars: readonly RunBar[]) => `Last ${bars.length} ${bars.length === 1 ? "run" : "runs"}, oldest first: ${bars.map(bar => TONE_WORDS[bar.tone]).join(", ")}`;
</script>

<div class="duty-card" data-tone={tone} data-open={open}>
  <div class="row" class:paused>
    <button type="button" class="summary" aria-expanded={open} onclick={() => { open = !open; }}>
      <span class="state"><StatusDot status={DOT[tone]} label={TONE_WORDS[tone]} /></span>
      <span class="words">
        <span class="name t-body-sm">{duty.name}</span>
        <span class="headline t-caption">
          {#if run?.error}helper failed ·
          {:else if first}<span data-headline>{first.label} <span class="value {first.color}">{valueText(first.value)}</span></span> ·
          {:else if !run}no run yet ·
          {/if}
          {scheduleLabel(duty.schedule)}
        </span>
      </span>
    </button>
    <IdChip id={duty.id} {chatId} href={boardHref(chatId, duty.id)} title="{duty.id} · {duty.name}" />
    <IconButton size="sm" icon="play" label="Run {duty.name} now" loading={busy === "run"} disabled={row.running} onclick={onrun} />
    <Switch label="{duty.name} on" checked={!paused} disabled={busy !== null} onchange={onswitch} />
    <IconButton size="sm" icon="more" label="More actions for {duty.name}" aria-haspopup="menu" aria-expanded={menuOpen}
      onclick={(event: MouseEvent) => { menuAnchor = event.currentTarget as HTMLElement; menuOpen = true; }} />
  </div>

  {#if open}
    <div class="detail t-body-sm">
      <p class="text" class:folded={long && !wholeText}>{duty.text}</p>
      {#if long}
        <button type="button" class="more-text t-caption" aria-expanded={wholeText} onclick={() => { wholeText = !wholeText; }}>{wholeText ? "Show less" : "Show more"}</button>
      {/if}

      {#if run?.error}
        <p class="failed" data-helper-failed>Helper failed. {run.error}</p>
      {:else if lights.length}
        <table class="lights t-caption">
          <thead>
            <tr><th scope="col">Light</th><th scope="col">Target</th><th scope="col" class="num">Last</th><th scope="col">Runs</th></tr>
          </thead>
          <tbody>
            {#each lights as light, index (index)}
              <tr data-light={light.tone}>
                <th scope="row">{light.label}</th>
                <td>{light.target}</td>
                <td class="num value {light.tone}">{light.value}<span class="sr-only">, {light.tone}</span></td>
                <td>
                  <span class="bars" role="img" aria-label={barsLabel(light.bars)}>
                    {#each light.bars as bar (bar.at)}<span class="bar {bar.tone}" use:tooltip={barTip(bar)}></span>{/each}
                  </span>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}

      <p class="when t-caption">
        {#if run}
          <span data-last-run>Ran at {whenLabel(run.at, now)}{#if run.job}{run.sent ? " and sent its lights to " : " and started "}<a href={hrefFor("agents", [run.job.id])}>{run.job.name}</a>{/if}.</span>
        {/if}
        <span>{nextLabel(row, now)}</span>
      </p>

      <form class="schedule" onsubmit={event => { event.preventDefault(); if (draft && scheduleChanged) onschedule(draft); }}>
        <ScheduleEditor bind:fields />
        {#if scheduleChanged}<Button type="submit" size="sm" variant="outline" loading={busy === "schedule"}>Save schedule</Button>{/if}
      </form>
    </div>
  {/if}
</div>

<Menu bind:open={menuOpen} anchor={menuAnchor} items={menuItems} label="Actions for {duty.name}" placement="bottom-end" />

<style>
  .duty-card {
    --light-green: var(--status-online);
    --light-amber: var(--status-away);
    --light-red: var(--border-danger);
    --light-none: var(--status-offline);
    min-width: 0;
  }
  .row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto auto auto; align-items: center; gap: var(--space-2); padding: var(--space-1) var(--space-2) var(--space-1) var(--space-1); border: 1px solid var(--border-standard); border-radius: var(--radius-container); }
  .summary { display: flex; align-items: center; gap: var(--space-3); min-width: 0; padding: var(--space-2); border: 0; border-radius: var(--radius-row); background: none; color: inherit; font: inherit; text-align: start; cursor: pointer; }
  .summary:hover { background: var(--affordance-ghost-hover); }
  .paused .summary { opacity: 0.7; }
  .state { display: grid; place-items: center; flex: none; width: 16px; height: 20px; }
  .words { display: grid; min-width: 0; }
  .name { color: var(--text-standard); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .headline { color: var(--text-subtle); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  /* A light's colour as text: the status colour mixed toward the text colour, which reads at 4.5:1 or more on the panel in both colour modes (amber alone reads 1.7:1 on white). */
  .value { font-variant-numeric: tabular-nums; }
  .value.green { color: color-mix(in oklab, var(--light-green) 55%, var(--text-standard)); }
  .value.amber { color: color-mix(in oklab, var(--light-amber) 55%, var(--text-standard)); }
  .value.red { color: color-mix(in oklab, var(--light-red) 55%, var(--text-standard)); }

  /* The one track is minmax(0, 1fr), so a long unbroken path in the text cannot widen an open card past the board. */
  .detail { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); padding: var(--space-3) var(--space-3) var(--space-2); overflow-wrap: anywhere; }
  .detail p { margin: 0; }
  .text { color: var(--text-standard); white-space: pre-wrap; }
  .text.folded { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; line-clamp: 4; overflow: hidden; }
  .more-text { justify-self: start; margin-block-start: calc(-1 * var(--space-1)); padding: 0; border: 0; background: none; color: var(--text-subtle); font: inherit; text-decoration: underline; cursor: pointer; }
  .more-text:hover { color: var(--text-standard); }
  .failed { color: var(--text-subtle); }

  .lights { width: 100%; border-collapse: collapse; color: var(--text-subtle); }
  .lights th, .lights td { padding: var(--space-1) var(--space-3) var(--space-1) 0; text-align: start; vertical-align: baseline; font-weight: 400; }
  .lights th:last-child, .lights td:last-child { padding-inline-end: 0; }
  .lights thead th { color: var(--text-metadata); border-bottom: 1px solid var(--border-standard); }
  .lights tbody th { color: var(--text-standard); }
  .lights .num { text-align: end; white-space: nowrap; }
  .lights .value { font-weight: 500; }
  .bars { display: inline-flex; gap: 2px; align-items: center; vertical-align: middle; }
  .bar { width: 6px; height: 10px; border-radius: 2px; background: var(--light-none); opacity: 0.35; }
  .bar.green { background: var(--light-green); opacity: 1; }
  .bar.amber { background: var(--light-amber); opacity: 1; }
  .bar.red { background: var(--light-red); opacity: 1; }
  /* Forced colours drop backgrounds, and a bar's colour is its reading, so the bars keep theirs. */
  @media (forced-colors: active) { .bar { forced-color-adjust: none; } }

  .when { display: flex; flex-wrap: wrap; column-gap: var(--space-2); color: var(--text-subtle); }
  .schedule { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
</style>
