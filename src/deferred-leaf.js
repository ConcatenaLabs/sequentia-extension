// One background command per wallet generation and kind; failures never reach callers.
export function deferredLeaf({ current, send, open = () => true, complete = () => {}, failed = () => {} }) {
  const pending = new Map();
  return (command, generation = current()) => {
    const key = `${generation}:${command}`;
    if (pending.has(key)) return;
    const job = Promise.resolve().then(async () => {
      while (generation === current() && open()) {
        const v = await send(command, generation);
        if (generation !== current() || !open()) return;
        if (command !== "deposits" || v?.result?.more !== true) {
          await complete(command, generation);
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }).catch(failed).finally(() => pending.delete(key));
    pending.set(key, job);
  };
}
export const instantBudgetRefusal = e => /past its instant budget of|a double-sign would pay the operator more than its bond costs it/i.test(String(e?.message || e || ''));
export const BUDGET_RECEIVE_LINE = 'This wallet holds as much as it can take in seconds; payments to it arrive after the next block until it has settled what it holds.';

export function reserveRefresh(S, now, every) {
  if (!S.open || !S.defaultMode || now < S.quietUntil) return false;
  if (S.refreshedAt && now - S.refreshedAt < every) return false;
  S.refreshedAt = now;
  return true;
}
