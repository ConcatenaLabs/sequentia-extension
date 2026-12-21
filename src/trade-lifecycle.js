import { walletStopped } from './wallet-stopped.js';

export function abortable(work, signal) {
  const refusal = () => signal.reason?.name === 'TimeoutError' ? signal.reason : walletStopped();
  if (signal.aborted) return Promise.reject(refusal());
  return new Promise((resolve, reject) => {
    const abort = () => reject(refusal());
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => { if (signal.aborted) throw refusal(); return work(); })
      .then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function boundedFetch(fetchFn, signalOf, ms = 20_000) {
  return async (url, init = {}) => {
    const signal = AbortSignal.any([signalOf(), AbortSignal.timeout(ms), ...(init.signal ? [init.signal] : [])]);
    const response = await abortable(() => fetchFn(url, { ...init, signal }), signal);
    return new Proxy(response, { get(target, key) {
      if (key === 'json' || key === 'text') return () => abortable(() => target[key](), signal);
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  };
}

export function tradeLife() {
  const controller = new AbortController(), pending = new Set();
  const life = {
    alive: true, controller,
    check() { if (!life.alive) throw walletStopped(); },
    run(work) {
      life.check();
      const p = Promise.resolve().then(() => { life.check(); return work(); }).then(value => { life.check(); return value; });
      pending.add(p);
      p.then(() => pending.delete(p), () => pending.delete(p));
      return p;
    },
    async stop() {
      life.alive = false;
      controller.abort();
      while (pending.size) await Promise.allSettled([...pending]);
    },
  };
  return life;
}

export function overviewMatches(current, captured, value, epoch, capturedEpoch) {
  return epoch === capturedEpoch && current?.tag === captured?.tag && current?.generation === captured?.generation && value?.tag === captured?.tag && value?.generation === captured?.generation;
}
