// One background command per wallet generation and kind; failures never reach callers.
export function deferredLeaf({ current, send, failed = () => {} }) {
  const pending = new Map();
  return (command, generation = current()) => {
    const key = `${generation}:${command}`;
    if (pending.has(key)) return;
    const job = Promise.resolve().then(() => {
      if (generation !== current()) return;
      return send(command, generation);
    }).catch(failed).finally(() => pending.delete(key));
    pending.set(key, job);
  };
}
export const instantBudgetRefusal = e => /instant budget/i.test(String(e?.message || e || ''));
export const BUDGET_RECEIVE_LINE = 'This wallet holds as much as it can take in seconds; payments to it arrive after the next block until it has settled what it holds.';
