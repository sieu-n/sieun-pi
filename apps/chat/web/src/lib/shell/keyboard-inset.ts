import { zoomScale } from "./zoom.svelte";

/**
 * Keeps the app above a phone's on-screen keyboard. iOS Safari, and Chrome on Android without `interactive-widget=resizes-content`, lay the
 * keyboard over the page and shrink only the visual viewport, so a composer at the bottom of a 100%-tall shell sat under the keys. This
 * attachment sets `--keyboard-inset` on its element to the height of the layout viewport the keyboard covers: the space below the visual
 * viewport's bottom edge, after any pan the browser made to show the focused field. A pinch zoom also shrinks the visual viewport, so a
 * scale above 1 reads as no keyboard.
 */
export function keyboardInset(element: HTMLElement): () => void {
  const view = window.visualViewport;
  if (!view) return () => {};
  let frame = 0;
  const update = () => {
    frame = 0;
    const covered = view.scale > 1 ? 0 : window.innerHeight - view.offsetTop - view.height;
    // The root's CSS zoom (zoom.svelte.ts) multiplies a px length set inside it, and these px are the window's.
    const inset = Math.max(0, Math.round(covered / zoomScale()));
    if (inset) element.style.setProperty("--keyboard-inset", `${inset}px`);
    else element.style.removeProperty("--keyboard-inset");
  };
  const schedule = () => {
    frame ||= requestAnimationFrame(update);
  };
  view.addEventListener("resize", schedule);
  view.addEventListener("scroll", schedule);
  update();
  return () => {
    cancelAnimationFrame(frame);
    view.removeEventListener("resize", schedule);
    view.removeEventListener("scroll", schedule);
    element.style.removeProperty("--keyboard-inset");
  };
}
