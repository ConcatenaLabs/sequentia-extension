// The Web Locks API (navigator.locks) as the extension's pages share it, for node --test (Node 22
// has none): exclusive locks by name, granted in the order asked; `ifAvailable` answers null at once
// when the lock is held; a pending request is dropped when its `signal` aborts; a lock goes straight
// to the next request waiting when its holder lets go (nobody can slip in between); `query` lists
// what is held and what waits.
export function fakeLocks() {
  const held = new Set();
  const queue = new Map();   // name -> [{ grant, reject }]
  const waiting = (name) => queue.get(name) || [];

  async function request(name, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    options = options || {};
    if (options.signal && options.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (held.has(name)) {
      if (options.ifAvailable) { await null; return callback(null); }
      await new Promise((grant, reject) => {
        const q = waiting(name);
        const entry = { grant, reject };
        q.push(entry);
        queue.set(name, q);
        if (options.signal) {
          options.signal.addEventListener('abort', () => {
            const i = q.indexOf(entry);
            if (i >= 0) { q.splice(i, 1); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }
          });
        }
      });
    } else {
      held.add(name);
      await null;
    }
    try { return await callback({ name, mode: 'exclusive' }); } finally {
      const next = waiting(name).shift();
      if (next) next.grant(); else held.delete(name);
    }
  }

  async function query() {
    return {
      held: [...held].map((name) => ({ name, mode: 'exclusive' })),
      pending: [...queue].flatMap(([name, q]) => q.map(() => ({ name, mode: 'exclusive' }))),
    };
  }

  return { request, query, isHeld: (name) => held.has(name) };
}
