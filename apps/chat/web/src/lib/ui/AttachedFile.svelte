<script lang="ts">
  import type { Upload } from "$lib/api/upload-progress.svelte";
  import { drawBitmap } from "./bitmap";
  import FileCard from "./FileCard.svelte";
  import IconButton from "./IconButton.svelte";
  import UploadRing from "./UploadRing.svelte";

  type Props = {
    /** What the thumb draws: the preview, or a HEIC photo's JPEG (upload-progress.svelte.ts `shownOf`). */
    src: string;
    /** The image's decoded copy (lib/api/attached-copy.ts), drawn in place of `src` when the page made one. */
    bitmap?: ImageBitmap | undefined;
    name: string;
    mimeType: string;
    size?: number | undefined;
    /** The upload's state; a ring while it runs, and a tap on a failed one starts it again. */
    upload?: Upload | undefined;
    /** What a tap on a failed upload does, when more than its upload must go again, as for a sent message that shows Not delivered. */
    onretry?: () => void;
    /** Shows an x that drops the file, as the composer does before the send. */
    onremove?: () => void;
  };
  let { src, bitmap, name, mimeType, size, upload, onretry, onremove }: Props = $props();

  const image = $derived(mimeType.startsWith("image/"));
  const busy = $derived(upload && upload.state.kind !== "done" ? upload.state : undefined);
  /**
   * The src the img has drawn. Until then the thumb is a plain tile under the ring: a HEIC photo, which Chrome and Firefox cannot draw, shows
   * there as a broken image until its JPEG comes from shrink.ts.
   */
  let drawn = $state<string>();
</script>

<div class="attachment" class:image class:busy={!!busy} data-attachment data-upload={upload?.state.kind}>
  {#if image}
    <div class="thumb">
      {#if bitmap}
        <canvas use:drawBitmap={{ bitmap, cover: true }}>{name}</canvas>
      {:else}
        <img {src} alt={name} class:drawn={drawn === src} onload={(e) => (drawn = e.currentTarget.getAttribute("src") ?? undefined)} />
      {/if}
    </div>
  {:else}
    <FileCard {name} {mimeType} {size} />
  {/if}
  {#if busy}
    <span class="state"><UploadRing state={busy} {name} size={image ? 32 : 36} /></span>
  {/if}
  {#if busy?.kind === "failed" && upload}
    <button type="button" class="retry" aria-label="Upload {name} again" onclick={onretry ?? upload.retry}></button>
  {/if}
  {#if onremove}
    <span class="remove"><IconButton icon="close" label="Remove {name}" size="xs" variant="glass" onclick={onremove} /></span>
  {/if}
</div>

<style>
  .attachment {
    position: relative;
  }
  /* The card fills the wrapper's height, so beside a 64 px thumb in the composer's row it is 64 px tall, as when it sat in the row itself. */
  .attachment:not(.image) {
    display: flex;
  }
  .thumb {
    width: 64px;
    height: 64px;
    border-radius: 12px;
    overflow: hidden;
    border: 1px solid var(--border-standard);
    background: var(--surface-inset);
  }
  .thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    transition: opacity var(--duration-fast) var(--ease-standard);
  }
  .thumb canvas {
    display: block;
    width: 100%;
    height: 100%;
    transition: opacity var(--duration-fast) var(--ease-standard);
  }
  .thumb img:not(.drawn) {
    visibility: hidden;
  }
  .busy .thumb img,
  .busy .thumb canvas {
    opacity: 0.6;
  }
  .state {
    position: absolute;
    display: grid;
    pointer-events: none;
  }
  .image .state {
    inset: 0;
    place-items: center;
  }
  /* Over a file card's 36 px type badge. */
  .attachment:not(.image) .state {
    top: 50%;
    left: var(--space-2);
    transform: translateY(-50%);
  }
  .retry {
    position: absolute;
    inset: 0;
    padding: 0;
    border: 0;
    border-radius: 12px;
    background: none;
    cursor: pointer;
  }
  .retry:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
  }
  /* 2 px inside the thumb's 1 px border, where the composer drew it before. */
  .remove {
    position: absolute;
    z-index: 1;
    top: 3px;
    right: 3px;
  }
  .attachment:not(.image) .remove {
    top: -6px;
    right: -6px;
  }
  /* A fingertip gets a 44 px target around the 20 px x (WCAG 2.5.5); the mouse look stays as it is. */
  @media (pointer: coarse) {
    .remove :global(.icon-btn) {
      position: relative;
    }
    .remove :global(.icon-btn)::after {
      content: "";
      position: absolute;
      inset: -12px;
    }
  }
</style>
