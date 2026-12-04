/**
 * The unit that pi-host's own systemd units for a fenced agent stop with: its network holder's scope (`fence-net.ts`) and each service the
 * agent starts through its unit broker (`fence-units.ts`). Only a test process names one, a service that ends when that process ends
 * (test/durable/run-folder.ts). pi-host names none, so its units outlive a pi-host restart. On 12-03 two runs of test-fence.test.ts were
 * cut before their cleanup and left 8 holder scopes running for 29 hours, since a holder ends only once its agent's folder is gone (p551).
 */
let boundTo: string | undefined;

/** Binds every unit started after this call to `unit`, or to nothing when `unit` is undefined. */
export function bindUnitsTo(unit: string | undefined): void {
  boundTo = unit;
}

/** systemd-run's options that stop a unit once the bound unit stops, or none. */
export const boundOptions = (): string[] => boundTo ? [`--property=BindsTo=${boundTo}`, `--property=After=${boundTo}`] : [];
