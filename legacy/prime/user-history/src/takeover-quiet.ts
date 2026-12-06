/**
 * The minute around a release's take-over of the chat's port, in which the successor's periodic sweeps skip their turns. At 01:27:40Z on
 * 12-06 release-60181a4 took the port while its idle-unload sweep and its duty scan's cut-run reruns ran, about 40 of the 90 CPU profile
 * samples of the take-over's 2 s, and the loop stalled 1,136 ms, 995 ms of it waiting for a CPU, with CI on 43 of 80 cores.
 */
export const TAKEOVER_QUIET_MS = 60_000;
let quietUntil = 0;

/** The successor starts its take-over: the sweeps skip their turns until `tookOver`. */
export function takingOver(): void { quietUntil = Infinity; }
/** The successor took the port: the sweeps skip their turns for TAKEOVER_QUIET_MS more. */
export function tookOver(now = performance.now()): void { quietUntil = now + TAKEOVER_QUIET_MS; }
export function inTakeover(now = performance.now()): boolean { return now < quietUntil; }

/** setInterval for a periodic sweep that skips its turn inside a take-over. */
export function everyOutsideTakeover(run: () => void, ms: number): ReturnType<typeof setInterval> {
  return setInterval(() => { if (!inTakeover()) run(); }, ms);
}
