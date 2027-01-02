/**
 * A cheap monotonic signal for the periodic cloud verification monitor.
 *
 * Every local queue write and every observable storage change bumps the
 * counter. Verification only has to run when the counter moved since the last
 * clean pass, which removes the steady-state cost of re-comparing four full
 * workspace snapshots every minute while nothing is changing.
 */
let dirtyCounter = 1;

export function markWorkspaceSyncDirty(): void {
  dirtyCounter += 1;
}

export function getWorkspaceSyncDirtyCounter(): number {
  return dirtyCounter;
}
