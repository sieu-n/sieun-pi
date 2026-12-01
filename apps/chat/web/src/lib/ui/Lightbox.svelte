<script lang="ts">
  import IconButton from "./IconButton.svelte";
  import { portal } from "./floating";

  type Props = {
    /** Image URL to show; null hides the lightbox. */
    src: string | null;
    alt?: string;
    /** SVG markup drawn inline in place of the image, fitted to the screen; Open original still opens `src`. */
    svg?: string;
    onclose: () => void;
  };
  let { src, alt = "", svg, onclose }: Props = $props();

  /** A modal dialog in the top layer: the page behind it is inert, and Esc fires cancel. */
  function modal(node: HTMLDialogElement) {
    const returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    node.showModal();
    return {
      destroy() {
        node.close();
        if (returnTo?.isConnected && (node.contains(document.activeElement) || document.activeElement === document.body)) returnTo.focus({ preventScroll: true });
      },
    };
  }

  /** A one-finger swipe down closes it, as a phone's photo viewer does; a diagram's own scroll keeps its swipes. */
  let swipeFrom: number | null = null;
  function touchStart(e: TouchEvent) {
    swipeFrom = e.touches.length === 1 && !(e.target as Element).closest(".svg-frame") ? e.touches[0]!.clientY : null;
  }
  function touchEnd(e: TouchEvent) {
    if (swipeFrom !== null && e.changedTouches[0]!.clientY - swipeFrom > 80) onclose();
    swipeFrom = null;
  }
</script>

{#if src}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions: Esc closes it through cancel, and the Close button is the keyboard path. -->
  <dialog use:portal use:modal class="lightbox" aria-label={alt || "Image"} onclick={onclose} oncancel={(e) => (e.preventDefault(), onclose())} onclose={(e) => e.currentTarget.isConnected && onclose()} ontouchstart={touchStart} ontouchend={touchEnd}>
    {#if svg}
      <div class="svg-frame">{@html svg}</div>
    {:else}
      <img {src} {alt} />
    {/if}
    <div class="bar">
      <IconButton icon="external" label="Open original" variant="glass" onclick={(e) => (e.stopPropagation(), window.open(src, "_blank", "noopener"))} />
      <IconButton icon="close" label="Close" variant="glass" onclick={onclose} />
    </div>
  </dialog>
{/if}

<style>
  .lightbox[open] {
    display: grid;
  }
  .lightbox {
    width: 100%;
    max-width: none;
    height: 100%;
    max-height: none;
    margin: 0;
    padding: 48px;
    border: none;
    /* A definite cell, so the image's max-height of 100% fits a portrait photo inside the window. */
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    place-items: center;
    background: transparent;
    overscroll-behavior: contain;
  }
  .lightbox::backdrop {
    overflow: hidden;
    overscroll-behavior: contain;
    background: rgb(0 0 0 / 80%);
    animation: fade var(--duration-base) var(--ease-standard);
  }
  img {
    max-width: 100%;
    max-height: 100%;
    border-radius: 12px;
    box-shadow: 0 8px 40px rgb(0 0 0 / 40%);
    cursor: default;
  }
  .svg-frame {
    max-width: 100%;
    max-height: 100%;
    overflow: auto;
    border-radius: 12px;
    box-shadow: 0 8px 40px rgb(0 0 0 / 40%);
  }
  .svg-frame :global(svg) {
    display: block;
    width: auto;
    height: auto;
    max-width: calc(100vw - 96px);
    max-height: calc(100vh - 96px);
  }
  .bar {
    position: absolute;
    top: 16px;
    right: 16px;
    display: flex;
    gap: 8px;
  }
  /* On a phone the photo takes the screen's width, or its height when it is taller, and the controls are 44 px finger targets (WCAG 2.5.5)
     clear of the notch. IconButton sets its size inline, so the size wins with !important. */
  @media (pointer: coarse) {
    .lightbox {
      padding: 0;
    }
    img {
      width: 100%;
      height: auto;
      object-fit: contain;
      border-radius: 0;
      box-shadow: none;
    }
    .bar {
      top: max(8px, env(safe-area-inset-top));
      right: max(8px, env(safe-area-inset-right));
    }
    .bar :global(.icon-btn) {
      width: 44px !important;
      height: 44px !important;
      border-radius: 50%;
    }
  }
  @keyframes fade {
    from {
      opacity: 0;
    }
  }
</style>
