// Each continuation re-enters the host queue, giving waiting user commands a turn.
export async function slicedSync(run, args, current = () => true) {
  let value;
  do {
    if (!current()) throw new Error('The wallet changed while preparing the review.');
    value = await run('run', { command: 'sync', args: { ...args, budget_ms: 100 } });
  } while (value?.result?.more === true);
  return value;
}
