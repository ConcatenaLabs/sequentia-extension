// Each continuation re-enters the host queue, giving waiting user commands a turn.
export async function slicedSync(run, args, current = () => true, maxSlices = 1000) {
  let value, slices = 0;
  do {
    if (!current()) throw new Error('The wallet changed while preparing the review.');
    if (slices >= maxSlices) throw new Error('Wallet sync exceeded the maximum number of slices.');
    slices++;
    value = await run('run', { command: 'sync', args: { ...args, budget_ms: 100 } });
    if (!current()) throw new Error('The wallet changed while preparing the review.');
  } while (value?.result?.more === true);
  return value;
}
