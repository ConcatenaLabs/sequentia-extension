// Round waits are orchestrated by the host; each blocking worker step is bounded.
export function commandDeadline(op, args = {}) {
  const command = op === 'run' ? args.command : op;
  if (['restore', 'create', 'participate', 'exit', 'care'].includes(command)) return 180_000;
  if (['open', 'sync', 'watch_bond'].includes(command)) return 60_000;
  return 30_000;
}
