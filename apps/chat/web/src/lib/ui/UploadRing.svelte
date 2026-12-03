<script lang="ts">
  import type { UploadState } from "$lib/api/upload-progress.svelte";
  import { percentOf } from "$lib/api/upload-progress.svelte";
  import Icon from "./Icon.svelte";

  type Props = {
    /** A finished upload draws nothing. */
    state: UploadState;
    /** The file's name, for the ring's accessible name. */
    name: string;
    size?: number;
  };
  let { state, name, size = 32 }: Props = $props();
  const percent = $derived(percentOf(state));
</script>

{#if state.kind === "preparing"}
  <span class="upload-ring" style:--size="{size}px" data-upload-ring="preparing">
    <progress class="ring" aria-label="Preparing {name}"></progress>
  </span>
{:else if state.kind === "sending"}
  <span class="upload-ring" style:--size="{size}px" data-upload-ring="sending">
    <progress class="ring" value={percent} max="100" aria-label="Uploading {name}" style:--value={percent}></progress>
  </span>
{:else if state.kind === "failed"}
  <span class="upload-ring failed" style:--size="{size}px" data-upload-ring="failed" role="img" aria-label="{name} did not upload" title={state.error}>
    <Icon name="refresh" size={Math.round(size * 0.55)} />
  </span>
{/if}

<style>
  /* A ring over a thumb or a file badge: a filled circle so it reads on any picture, and the share sent as a conic arc (modern-web-guidance progress-ring). */
  .upload-ring {
    display: grid;
    place-items: center;
    width: var(--size);
    height: var(--size);
    border-radius: 50%;
    background: var(--surface-popover);
    box-shadow: var(--shadow-sm);
    color: var(--text-standard);
    pointer-events: none;
  }
  .ring {
    width: calc(var(--size) - 6px);
    height: calc(var(--size) - 6px);
    border: 0;
    border-radius: 50%;
    appearance: none;
    background: conic-gradient(var(--text-standard) calc(var(--value) * 1%), var(--affordance-subtle) 0);
    mask-image: radial-gradient(transparent calc(50% - 3px), black calc(50% - 2.5px));
  }
  .ring::-webkit-progress-bar,
  .ring::-webkit-progress-value {
    background: none;
  }
  .ring::-moz-progress-bar {
    background: none;
  }
  /* No value yet, while the page makes the JPEG: a quarter arc that turns (modern-web-guidance spinner), slower under reduced motion. */
  .ring:indeterminate {
    background: conic-gradient(var(--text-standard) 25%, var(--affordance-subtle) 0);
    animation: upload-ring-turn 1s linear infinite;
  }
  :global(:root.typing) .ring:indeterminate {
    animation-play-state: paused;
  }
  @media (prefers-reduced-motion: reduce) {
    .ring:indeterminate {
      animation-duration: 6s;
    }
  }
  @keyframes upload-ring-turn {
    to {
      rotate: 1turn;
    }
  }
  .failed {
    color: var(--border-danger);
  }
  @media (forced-colors: active) {
    .ring {
      forced-color-adjust: none;
      background: conic-gradient(CanvasText calc(var(--value) * 1%), Canvas 0);
    }
    .ring:indeterminate {
      background: conic-gradient(CanvasText 25%, Canvas 0);
    }
  }
</style>
