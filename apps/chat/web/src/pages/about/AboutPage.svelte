<script lang="ts">
  import { reads, view, type AboutReport } from "$lib/api";
  import { get } from "$lib/api/client";
  import { Button, CardGroup, Disclosure, EmptyState, IconButton, LoadingText, Page, PanelHeader, ShowAllList, StatusDot, tooltip } from "$lib/ui";
  import PartRow from "./PartRow.svelte";
  import { grouped, partState, readAtLabel } from "./about";

  /**
   * About: every part of the agent setup each box runs, from GET /api/about. Each box lists its parts under a few headings, one PartRow
   * each, and the repo folders no box runs sit folded at the end. The server answers from its last read of each box and reads again behind
   * the answer, so a report that says `reading` is followed by one waited read, which brings the fresh parts. An away box keeps the parts
   * of its last good read and says when that was.
   */
  const about = view(() => reads.about());
  const report = $derived(about.value);
  let waiting = $state(false);
  /** One waited read at a time: the kept read can answer twice while the first waits (the walk of 11-30 saw two `?wait=1` calls in 1 of 4 opens). */
  let asked = false;

  async function readFresh(): Promise<void> {
    if (asked) return;
    asked = true;
    waiting = true;
    try {
      about.set(await get<AboutReport>({ path: `${reads.about().path}?wait=1` }, { background: "shown" }));
    } catch {
      // The parts on screen stay; the next open reads again.
    } finally {
      asked = false;
      waiting = false;
    }
  }
  $effect(() => {
    if (about.value?.reading) void readFresh();
  });
</script>

<Page measure="wide">
  {#snippet header()}
    <PanelHeader title="About" icon="info" level={1}>
      {#snippet actions()}<IconButton icon="refresh" label="Read again" size="sm" loading={about.loading || waiting} onclick={() => void readFresh()} />{/snippet}
    </PanelHeader>
  {/snippet}

  {#if !report && about.error}
    <EmptyState icon="info" title="About didn't load" description={about.error}>
      {#snippet action()}<Button variant="outline" size="sm" onclick={() => void about.refresh()}>Try again</Button>{/snippet}
    </EmptyState>
  {:else if !report}
    <LoadingText text="Reading what each box runs…" />
  {:else}
    <div class="boxes" data-testid="about-hosts">
      {#each report.hosts as host (host.box)}
        {@const faults = (host.parts ?? []).filter((part) => partState(part).wrong).length}
        <section class="box" data-testid="about-host-{host.box}" data-state={host.state} aria-labelledby="about-box-{host.box}">
          <header>
            <h2 id="about-box-{host.box}">{host.box}</h2>
            <span class="state" use:tooltip={host.error ?? ""}>
              <StatusDot status={host.state === "up" ? "online" : "away"} />
              <span>{host.state === "away" ? (host.readAt ? `Away, last read ${readAtLabel(host.readAt)}` : "Away, never read") : host.error ? "Up, read failed" : "Up"}</span>
              {#if host.parts}<span data-testid="part-count">{host.parts.length} {host.parts.length === 1 ? "part" : "parts"}</span>{/if}
              {#if faults}<span class="faults" data-testid="part-faults">{faults} {faults === 1 ? "needs" : "need"} a look</span>{/if}
            </span>
          </header>
          {#if !host.parts}
            <p class="none">{host.error ?? (report.reading && host.state === "up" ? "Reading…" : "Not read yet")}</p>
          {:else}
            {#each grouped(host.parts) as { group, parts } (group)}
              <CardGroup title={group} level={3}>
                <ShowAllList items={parts} key={(part) => part.id} noun="parts" label="{group} on {host.box}" dense popup>
                  {#snippet row(part)}
                    {@const shown = partState(part)}
                    <PartRow id={part.id} name={part.name} purpose={part.purpose} dot={shown.dot} state={shown.text} wrong={shown.wrong} stateTitle={shown.title} version={part.version} />
                  {/snippet}
                </ShowAllList>
              </CardGroup>
            {/each}
          {/if}
        </section>
      {/each}
      {#if report.folders.length}
        <div data-testid="about-folders">
          <Disclosure title="In the repo, no process of its own" detail={String(report.folders.length)}>
            <CardGroup>
              <ul class="folders" aria-label="Repo folders with no process of their own">
                {#each report.folders as folder (folder.path)}
                  <PartRow id={folder.path} name={folder.name} purpose={folder.purpose} state={folder.loadedBy ?? "Runs nowhere"} wrong={folder.loadedBy === null} />
                {/each}
              </ul>
            </CardGroup>
          </Disclosure>
        </div>
      {/if}
    </div>
  {/if}
</Page>

<style>
  .boxes,
  .box {
    display: flex;
    flex-direction: column;
  }
  .boxes {
    gap: var(--space-8);
  }
  .box {
    gap: var(--space-5);
  }
  header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--space-4);
    padding: 0 4px;
  }
  h2 {
    margin: 0;
    font: var(--text-body-lg);
    font-weight: 500;
  }
  .state {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    color: var(--text-subtle);
    font: var(--text-caption);
  }
  .state > span + span::before {
    content: "·";
    margin-right: var(--space-2);
    color: var(--text-metadata);
  }
  .faults {
    color: var(--text-danger);
  }
  .none {
    margin: 0;
    padding: 0 4px;
    font: var(--text-body-sm);
    color: var(--text-metadata);
  }
  .folders {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  /* The shared list's Show all control sits at the card's left edge without this inset. */
  .box :global(.show-all) {
    margin: 10px 16px;
  }
</style>
