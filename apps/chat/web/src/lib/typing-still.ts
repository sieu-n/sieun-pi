/**
 * While he types, every animation with no end holds still, and it moves again 3 s after his last key. A running animation makes Chromium
 * draw a frame on every vsync, and each key's frame then reached the screen about 20 ms later: in the box's Chrome at 1512 x 945 and 2 device
 * px a px, 232 of 240 thread composer keys took 16 ms or more by Event Timing with the sidebar's working dots hopping, and 19 of 240 with
 * them still (p566, ~/work/p566/result.md). His Chrome on 12-03 spent 30 ms p50 of each key after our render.
 * The pause starts after the first key's frame, because a pause in that frame made it 8 ms later at p50 over 40 keys typed 1.8 s apart.
 * Each such animation pauses under `:root.typing` in its own rule, and test/shell/typing-still.test.ts fails on one that does not.
 */
const QUIET_MS = 3000;

export function stillWhileTyping(root: HTMLElement = document.documentElement): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pause = () => root.classList.add("typing");
  const resume = () => {
    timer = undefined;
    root.classList.remove("typing");
  };
  const onKey = () => {
    if (timer === undefined) requestAnimationFrame(() => setTimeout(pause));
    else clearTimeout(timer);
    timer = setTimeout(resume, QUIET_MS);
  };
  addEventListener("keydown", onKey, { capture: true, passive: true });
  addEventListener("input", onKey, { capture: true, passive: true });
}
