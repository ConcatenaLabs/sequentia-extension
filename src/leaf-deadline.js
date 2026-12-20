// Only explicitly known queries receive the shorter bound.
export const HUNG_MS = 600_000;
const READS = new Set([
  'channels', 'balance', 'coins', 'places', 'server_info', 'receive',
  'history', 'status', 'summary', 'address', 'addresses', 'utxos',
  'participations', 'deposits_status', 'watch_status', 'swap_read',
  'order_read', 'info', 'orders', 'swaps', 'offboards',
  'record', 'boards', 'schedule', 'refusals', 'quote', 'board_quote',
  'exit_quote', 'take_quote', 'order_quote', 'plans', 'claims', 'distributions',
  'settle_quote', 'order_fill_resting_quote', 'offboard_quote',
  'lightning_pay_quote', 'lightning_receive_quote', 'lightning_payments',
  'lightning_receives',
]);
export function isReadOnly(op, args = {}) {
  return op === 'run' && READS.has(args.command);
}
export function workerRefusal(op, args = {}) {
  const read = isReadOnly(op, args);
  return { kind: 'worker', code: read ? 'wallet_read_timeout' : 'wallet_write_timeout',
    message: read
      ? 'Nothing was sent: the wallet did not answer in time. Try again in a moment.'
      : 'The wallet did not answer in time; check your balance and history before trying again.' };
}
export function commandDeadline(op, args = {}) {
  const command = op === 'run' ? args.command : op;
  if (command === 'exists' || command === 'open') return 120_000;
  if (command === 'sync' || command === 'deposits') return 240_000;
  return isReadOnly(op, args) ? 60_000 : HUNG_MS;
}
