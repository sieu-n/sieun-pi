<script lang="ts" generics="P extends Record<string, unknown>">
  import type { LazyPage } from "./lazy-pages.svelte";

  /** Draws a lazy page (lazy-pages.svelte.ts), fetching its chunk first when nothing loaded it yet; `props` go to the page. */
  let { page, props }: { page: LazyPage<P>; props?: P } = $props();
  $effect(() => void page.load().catch(() => undefined));
  const View = $derived(page.component);
</script>

{#if View}<View {...props ?? ({} as P)} />{/if}
