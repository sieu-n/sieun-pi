/**
 * The time each step of a server's stop took, with the stop thread's CPU and the GC pauses in it, for the hand-over's "stopped in" line
 * (server/handoff.ts). On 11-29 one hand-over's old server stopped in 5,867 ms and calls waited in the socket's queue all that time, and
 * nothing said which step it was.
 */
import { PerformanceObserver } from "node:perf_hooks";

export class StopTimes {
  private readonly began = performance.now();
  private last = this.began;
  private readonly cpu = process.threadCpuUsage();
  private readonly parts: string[] = [];
  private gcMs = 0;
  private gcs = 0;
  private readonly observer = new PerformanceObserver(list => this.count(list.getEntries()));

  constructor() {
    this.observer.observe({ entryTypes: ["gc"] });
  }

  /** Ends the step that ran since the last mark; a step under 1 ms is left out of the line. */
  mark(step: string, detail = ""): void {
    const now = performance.now();
    const ms = Math.round(now - this.last);
    this.last = now;
    if (ms >= 1) this.parts.push(`${step} ${ms} ms${detail ? ` (${detail})` : ""}`);
  }

  /** The line: each step's time, then the CPU and GC of the whole stop. */
  end(): string {
    this.count(this.observer.takeRecords());
    this.observer.disconnect();
    const used = process.threadCpuUsage(this.cpu);
    const cpuMs = Math.round((used.user + used.system) / 1000);
    const wall = Math.round(performance.now() - this.began);
    return `${this.parts.join(", ") || "no step over 1 ms"}; ${cpuMs} ms of ${wall} ms on CPU, GC ${Math.round(this.gcMs)} ms in ${this.gcs} pauses`;
  }

  private count(entries: readonly { duration: number }[]): void {
    for (const entry of entries) {
      this.gcMs += entry.duration;
      this.gcs += 1;
    }
  }
}
