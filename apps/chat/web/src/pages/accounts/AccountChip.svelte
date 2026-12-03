<script lang="ts">
  import { untrack } from "svelte";
  import type { ModelRef } from "$lib/api";
  import type { AccountsView, NewChatAccount } from "$lib/api/shared/types.ts";
  import Avatar from "$lib/ui/Avatar.svelte";
  import Chip from "$lib/ui/Chip.svelte";
  import Icon from "$lib/ui/Icon.svelte";
  import Spinner from "$lib/ui/Spinner.svelte";
  import { toast } from "$lib/ui/toast.svelte";
  import { tooltip } from "$lib/ui/tooltip";
  import AccountPicker from "./AccountPicker.svelte";
  import { READ_AGAIN_MS } from "$lib/api/read-ahead";
  import { accountsApi } from "./api";
  import { live } from "$lib/api/live.svelte";
  import { accountsView, keepPushed } from "./views";
  import { PROVIDER_LABEL, resetText, resolutionSentence, resolvedAccount, shownWindows, threadProvider, windowLabel } from "./model";
  import UsageMeters from "./UsageMeters.svelte";

  /**
   * The account a thread draws on, with its usage meters. `thread` is any sw factory id (a conversation, an agent or a DM room) and `model`
   * the thread's model, for its provider and its per-model window; with none the chip takes the one the server read (`shown`). A click opens the account picker, and a pick runs `use` or `follow` on
   * the thread. With `onchoose` there is no thread yet: the chip holds `choice` for a new agent or chat and runs nothing. `agent` names whose
   * account it is where the room does not, as in a channel header: the chip leads with the agent's avatar and its tip and picker name it.
   */
  let {
    thread,
    model = null,
    choice = null,
    agent = null,
    onchoose,
  }: {
    thread: string | null;
    model?: ModelRef | null;
    choice?: NewChatAccount | null;
    agent?: { id: string; name: string } | null;
    onchoose?: (account: NewChatAccount | null) => void;
  } = $props();

  let view = $state<AccountsView | null>(null);
  let failed = $state(false);
  let open = $state(false);
  let busy = $state(false);
  let anchor = $state<HTMLElement>();

  const modelId = $derived(model?.id ?? null);
  /**
   * The thread's model: the caller's, else the one the server read for the thread (AccountsView `model`). A channel's page holds no card of
   * a test member, and on 12-01 its chip of a member on Codex named the pool's first provider, "No Claude account".
   */
  const shown = $derived(model ?? view?.model ?? null);
  const modelText = $derived(shown ? `${shown.id} ${shown.label}` : null);
  const choosing = $derived(onchoose !== undefined);
  const provider = $derived(view ? threadProvider(view.providers, shown?.provider) : undefined);
  const providerName = $derived(provider ? PROVIDER_LABEL[provider.provider] : null);
  const choosingManual = $derived(choosing && choice !== null && choice.provider === provider?.provider);
  const selection = $derived(choosing ? undefined : provider?.resolution?.selection);
  const manual = $derived(choosingManual || selection?.mode === "manual");
  const account = $derived(choosingManual ? provider?.rows.find((row) => row.id === choice?.id) : provider ? resolvedAccount(provider) : undefined);
  const accountLabel = $derived(
    account?.label ?? (choosingManual ? choice?.id : selection?.mode === "manual" ? selection.account_id : provider?.resolution?.email) ?? null,
  );
  const accountError = $derived(choosingManual ? null : (provider?.resolution?.error ?? provider?.error ?? null));
  const label = $derived(
    failed ? "Accounts unavailable" : !view ? "Account" : (accountLabel ?? (providerName ? `No ${providerName} account` : "No account pool")),
  );
  const modeText = $derived(!view || failed ? null : choosing ? (choosingManual ? "Manual" : "Auto") : selection ? (manual ? "Manual" : "Auto") : null);
  const warning = $derived(failed || (view !== null && (!accountLabel || accountError !== null)));
  const windows = $derived(account?.windows ?? []);
  const reason = $derived.by(() => {
    if (failed) return "The account pool did not answer.";
    if (!provider) return view ? "This box has no account pool." : "Reading the account pool.";
    if (!choosing) return resolutionSentence(provider);
    if (choosingManual) return `Manual keeps ${accountLabel} for the new thread.`;
    return accountLabel ? `Auto lets the pool pick. Its next pick is ${accountLabel}.` : "Auto lets the pool pick when the thread starts.";
  });
  const title = $derived(
    [
      ...(agent ? [`The account ${agent.name} uses.`] : []),
      reason,
      ...(accountError && !reason.includes(accountError) ? [accountError] : []),
      ...shownWindows(windows, modelText).map((window) => `${windowLabel(window)} ${Math.round(window.pct)}%${resetText(window) ? `, ${resetText(window)}` : ""}`),
      choosing ? "Choose the account for the new thread." : "Choose the account for this thread.",
    ].join("\n"),
  );
  const value = $derived(choosing ? (choosingManual ? (choice?.id ?? null) : null) : selection?.mode === "manual" ? selection.account_id : null);

  async function load(id: string | null, forModel: string | null, fresh = false): Promise<void> {
    try {
      const next = await accountsView({ thread: id, model: forModel }, fresh);
      // A read with no model answers the thread's own, which serves the header that names it since.
      if (id === threadId && (forModel === modelId || (forModel === null && next.model?.id === modelId))) {
        view = next;
        failed = false;
      }
    } catch {
      if (id === threadId && forModel === modelId) failed = true;
    }
  }

  /**
   * The thread by value. A parent passes `thread={agent.id}`, a getter that reads the whole live card, so an effect that read `thread` ran
   * again at every new card: on 11-27 a walk of the live page read ag_devops-guy's accounts 25 times in 3 min (~/work/p354-reread-walk).
   */
  const threadId = $derived(thread);

  /** The thread the shown `view` was read for. */
  let viewThread: string | null = null;

  /**
   * The chip reads the pool again every `READ_AGAIN_MS` while the page shows, and takes the `accounts` event the server sends when its
   * read behind an answer finds a change. A DM's chip shows before the room's
   * header and reads with no model, and the server answers the thread's model: when the header then names that model, the chip keeps its
   * answer. Before, the chip waited for the header and read after it, and said "Account" until then: on 12-01 a WebKit walk of a Mac
   * agent's DM read the header at 3.2 s and the pool at 6.7 s (~/work/p491-mac-account-line/probe2.mjs).
   */
  $effect(() => {
    const id = threadId;
    const forModel = modelId;
    const held = untrack(() => view);
    const keep = held !== null && viewThread === id && forModel !== null && held.model?.id === forModel;
    if (!keep) {
      view = null;
      failed = false;
      viewThread = id;
      void load(id, forModel);
    }
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load(id, forModel, true);
    }, READ_AGAIN_MS);
    return () => clearInterval(timer);
  });

  /** The view the server read behind an answer it gave from what it kept, when the pool said something else (LiveEvent `accounts`). */
  $effect(() =>
    live.on((event) => {
      if (event.type !== "accounts" || event.thread !== threadId || event.model !== modelId) return;
      keepPushed({ thread: event.thread, model: event.model }, event.view);
      if (!busy) {
        view = event.view;
        failed = false;
      }
    }),
  );

  async function choose(next: string | null): Promise<void> {
    if (!provider) return;
    if (onchoose) {
      onchoose(next ? { provider: provider.provider, id: next } : null);
      return;
    }
    if (!thread || busy) return;
    busy = true;
    try {
      const answer = await accountsApi.action(
        next ? { action: "use", provider: provider.provider, account: next, id: thread } : { action: "follow", provider: provider.provider, id: thread },
      );
      if (answer.notice) toast.show(answer.notice);
      await load(thread, modelId, true);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The account did not change");
    } finally {
      busy = false;
    }
  }
</script>

<!-- A box with no account pool shows no chip: no account is in use there (AccountsView.absent). -->
{#if !view?.absent}
<span
  class="account-chip"
  class:warning
  bind:this={anchor}
  use:tooltip={{ text: title, placement: "bottom" }}
  data-testid="account-chip"
  data-mode={modeText?.toLowerCase()}
  data-account={account?.id}
  data-agent={agent?.id}
>
  <Chip size="sm" onclick={() => (open = !open)}>
    {#if agent}<Avatar name={agent.name} kind="agent" seed={agent.id} size={16} title="" />{/if}
    {#if busy}<Spinner size={12} label="Changing the account" />{:else if warning}<Icon name="warning" size={14} />{/if}
    {#if modeText}<span class="mode">{modeText}</span>{/if}
    <span class="name">{label}</span>
    <span class="meters"><UsageMeters {windows} model={modelText} /></span>
    <Icon name="chevron-down" size={12} />
  </Chip>
</span>
{#if provider}
  <AccountPicker
    bind:open
    {anchor}
    {provider}
    model={modelText}
    {value}
    thread={choosing ? null : thread}
    label={choosing ? `${providerName} account for the new thread` : agent ? `${providerName} account for ${agent.name}` : undefined}
    onchoose={(next) => void choose(next)}
  />
{/if}
{/if}

<style>
  .account-chip {
    display: inline-flex;
    min-width: 0;
    max-width: 100%;
  }
  .account-chip :global(.chip) {
    padding: 2px 8px;
    gap: 6px;
  }
  .mode {
    color: var(--text-subtle);
  }
  .name {
    max-width: 180px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .warning .name {
    color: var(--text-danger);
  }
  .meters {
    display: inline-flex;
    gap: 8px;
    margin-left: 2px;
    padding-left: 8px;
    border-left: 1px solid var(--border-standard);
  }
  .meters:empty {
    display: none;
  }
  @media (max-width: 720px) {
    .meters {
      display: none;
    }
  }
  @container conversation (max-width: 1000px) {
    .meters {
      display: none;
    }
  }
  @container conversation (max-width: 640px) {
    .name {
      display: none;
    }
  }
</style>
