<script lang="ts">
  import { mount, unmount } from "svelte";
  import Lightbox from "./Lightbox.svelte";
  import Mermaid from "./Mermaid.svelte";
  import { openArtifact, openBlock } from "./artifact-opener";
  import { renderInline, renderMarkdown, type MarkdownContext } from "./markdown";
  import { whenVisible } from "./mermaid";

  type Props = {
    text: string;
    /** inline renders only inline markdown with line breaks, for the owner's bubbles and one-line rows. */
    inline?: boolean;
    context?: MarkdownContext;
    /** Draw a blinking caret after the text while it streams; diagrams wait until streaming stops. */
    streaming?: boolean;
    /** An artifact link was clicked: `job:<name>`, `thread:<id>`, `file:<path>` or `wiki:<path>`. Without it a wiki or thread link opens in the viewer popup (lib/ui/artifact-opener.ts). */
    onartifact?: (target: string, e: MouseEvent) => void;
    onboardid?: (id: string, chatId: string, e: MouseEvent) => void;
    onmention?: (id: string, kind: string, e: MouseEvent) => void;
    class?: string;
  };
  let { text, inline = false, context = {}, streaming = false, onartifact, onboardid, onmention, class: className = "" }: Props = $props();

  let root = $state<HTMLElement>();
  let lightbox = $state<{ src: string; alt: string; svg?: string } | null>(null);
  const html = $derived(inline ? renderInline(text, context) : renderMarkdown(text, context));

  /**
   * A diagram that does not parse falls back to its code block, with mermaid's first error line above it. One whose drawing code did not
   * download falls back the same way and says that, since its source may be fine.
   */
  function showSource(block: HTMLElement, message: string, kind: "parse" | "load") {
    block.classList.add("diagram-failed");
    const note = block.querySelector<HTMLElement>(".diagram-error");
    if (note) {
      note.textContent = `This diagram did not ${kind}, so here is its source. ${message}`;
      note.hidden = false;
    }
    const pre = block.querySelector("pre");
    const slot = block.querySelector<HTMLElement>(".diagram-slot");
    if (pre) pre.hidden = false;
    if (slot) slot.hidden = true;
    block.querySelector<HTMLElement>("[data-diagram-toggle]")?.remove();
    block.querySelector<HTMLElement>("[data-diagram-expand]")?.remove();
  }

  // Diagrams mount only once they come near the viewport, so a long history loads mermaid for none of them until one scrolls in.
  $effect(() => {
    void html;
    if (!root || streaming) return;
    const mounted: ReturnType<typeof mount>[] = [];
    const cancels: (() => void)[] = [];
    const slots: HTMLElement[] = [];
    for (const block of root.querySelectorAll<HTMLElement>(".diagram-block")) {
      const slot = block.querySelector<HTMLElement>(".diagram-slot");
      const source = block.querySelector("code")?.textContent ?? "";
      if (!slot || slot.dataset.mounted) continue;
      slot.dataset.mounted = "1";
      slots.push(slot);
      cancels.push(
        whenVisible(slot, () => {
          mounted.push(mount(Mermaid, { target: slot, props: { source, onerror: (message: string, kind: "parse" | "load") => showSource(block, message, kind) } }));
        }),
      );
    }
    return () => {
      for (const cancel of cancels) cancel();
      for (const m of mounted) void unmount(m);
      for (const slot of slots) delete slot.dataset.mounted;
    };
  });

  // A favicon that does not load goes away, and a broken image becomes a line that names it. `error` does not bubble, so this listens in capture.
  $effect(() => {
    const el = root;
    if (!el) return;
    const onError = (e: Event) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement)) return;
      if (img.classList.contains("favicon")) img.remove();
      else if (img.classList.contains("md-image")) {
        const note = document.createElement("span");
        note.className = "inert-image";
        note.textContent = `Image did not load: ${img.dataset.source || img.alt || img.src}`;
        img.replaceWith(note);
      }
    };
    el.addEventListener("error", onError, true);
    return () => el.removeEventListener("error", onError, true);
  });

  /**
   * A drawn diagram opens in the lightbox at twice its size on a panel-colored ground. The lightbox draws it inline, because an SVG file in an
   * img cannot load the page's Inter, and its labels, sized for Inter, clip in a fallback font; Open original opens the SVG file.
   */
  function openDiagram(svg: SVGSVGElement) {
    const clone = svg.cloneNode(true) as SVGSVGElement;
    const box = svg.viewBox.baseVal;
    if (box?.width && box.height) {
      clone.setAttribute("width", String(Math.round(box.width * 2)));
      clone.setAttribute("height", String(Math.round(box.height * 2)));
    }
    clone.style.maxWidth = "none";
    clone.style.background = getComputedStyle(document.documentElement).getPropertyValue("--surface-panel").trim() || "#fff";
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: "image/svg+xml" }));
    clone.style.removeProperty("max-width");
    clone.style.removeProperty("min-width");
    lightbox = { src: url, alt: "Diagram", svg: clone.outerHTML };
  }

  function closeLightbox() {
    if (lightbox?.src.startsWith("blob:")) URL.revokeObjectURL(lightbox.src);
    lightbox = null;
  }

  function onclick(e: MouseEvent) {
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return;
    const copy = el.closest<HTMLElement>("[data-copy]");
    if (copy) {
      const code = copy.closest(".code-block")?.querySelector("code")?.textContent ?? "";
      void navigator.clipboard.writeText(code).then(() => {
        copy.textContent = "Copied";
        setTimeout(() => (copy.textContent = "Copy"), 1200);
      });
      return;
    }
    const openTable = el.closest<HTMLElement>("[data-open-table]");
    if (openTable) {
      const table = openTable.closest(".table-block");
      const columns = table?.querySelectorAll("thead th").length ?? 0;
      const rows = table?.querySelectorAll("tbody tr").length ?? 0;
      openBlock({ kind: "table", markdown: openTable.dataset.openTable ?? "", label: `${columns} columns, ${rows} rows` });
      return;
    }
    const openCode = el.closest<HTMLElement>("[data-open-code]");
    if (openCode) {
      const block = openCode.closest(".code-block");
      const code = block?.querySelector("code")?.textContent ?? "";
      const language = block?.querySelector(".code-lang")?.textContent ?? "";
      const fence = "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));
      openBlock({ kind: "code", markdown: `${fence}${language === "text" ? "" : language}\n${code}\n${fence}`, label: language === "text" ? "Code" : language });
      return;
    }
    const expand = el.closest<HTMLElement>("[data-expand]");
    if (expand) {
      const block = expand.closest(".code-block");
      const folded = !!block?.classList.toggle("folded");
      expand.textContent = folded ? `Show all ${expand.dataset.lines} lines` : "Show less";
      expand.setAttribute("aria-expanded", String(!folded));
      if (folded) block?.scrollIntoView({ block: "nearest" });
      return;
    }
    const toggle = el.closest<HTMLElement>("[data-diagram-toggle]");
    if (toggle) {
      const block = toggle.closest(".diagram-block");
      const pre = block?.querySelector("pre");
      const slot = block?.querySelector<HTMLElement>(".diagram-slot");
      if (pre && slot) {
        pre.hidden = !pre.hidden;
        slot.hidden = !pre.hidden;
        toggle.textContent = pre.hidden ? "Source" : "Diagram";
      }
      return;
    }
    const expandDiagram = el.closest("[data-diagram-expand]");
    const drawn = expandDiagram ? expandDiagram.closest(".diagram-block")?.querySelector(".diagram-slot svg") : el.closest(".diagram-slot svg");
    if (drawn instanceof SVGSVGElement) {
      openDiagram(drawn);
      return;
    }
    if (expandDiagram) return;
    const img = el.closest<HTMLImageElement>("img.md-image");
    if (img) {
      e.preventDefault();
      // The post draws a sized copy (markdown.ts `sizedImage`); the lightbox opens the file itself.
      lightbox = { src: new URL(img.dataset.full ?? (img.src || img.dataset.src || ""), location.href).href, alt: img.alt };
      return;
    }
    const chip = el.closest<HTMLElement>("[data-board-id]");
    if (chip && onboardid) {
      e.preventDefault();
      onboardid(chip.dataset.boardId!, chip.dataset.chatId ?? "", e);
      return;
    }
    const mention = el.closest<HTMLElement>("[data-mention-id]");
    if (mention && onmention) {
      e.preventDefault();
      onmention(mention.dataset.mentionId!, mention.dataset.mentionKind ?? "person", e);
      return;
    }
    const link = el.closest<HTMLElement>(".artifact-link");
    const target = link?.dataset.target;
    if (link && target) {
      const newTab = e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0;
      if (link.hasAttribute("target") && newTab) return;
      // Without a page handler a wiki or thread link opens in the shell's viewer popup; with no viewer the browser follows the link.
      if (onartifact || openArtifact(target)) e.preventDefault();
      else if (link.hasAttribute("target")) return;
      else e.preventDefault();
      if (onartifact) onartifact(target, e);
      else if (target.startsWith("file:")) void navigator.clipboard.writeText(target.slice(5));
    }
  }
</script>

<!-- Clicks inside rendered HTML are delegated here; every target inside is a link or a button. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<svelte:element this={inline ? "span" : "div"} bind:this={root} class="prose {className}" class:inline class:streaming {onclick}>
  {@html html}
</svelte:element>

<Lightbox src={lightbox?.src ?? null} alt={lightbox?.alt ?? ""} svg={lightbox?.svg} onclose={closeLightbox} />
