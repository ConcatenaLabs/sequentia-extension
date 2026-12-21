// The leaf host's move in, release and facts for the trade composer (offscreen-leaves.js,
// sequentia-extension#207), on a stand-in library.
//   node --test test/composer-host.test.mjs
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const A = 'aa'.repeat(32);
const W = { tag: 'w1', generation: 'g1' };

function library({ onchain = 1000n } = {}) {
  const L = { calls: [], onchain, coins: [], gates: [] };
  // The library holds the `nth` call of `command` until the returned function is called.
  L.gate = (command, nth = 1) => { let open; const p = new Promise((r) => { open = r; }); L.gates.push({ command, nth, p }); return open; };
  L.held = (command) => { const n = L.calls.filter((c) => c.command === command).length; return L.gates.find((g) => g.command === command && g.nth === n)?.p; };
  L.run = (command, args) => {
    L.calls.push({ command, args });
    switch (command) {
      case 'info': return { operator: 'op', server_info: { assets: [{ asset: A, min_leaf: '10' }] } };
      case 'balance': return { arca: {}, sequentia_onchain: { [A]: String(L.onchain) } };
      case 'board_quote': return { fee: { asset: A, amount: '1' } };
      case 'board': L.onchain = 0n; return { txid: 'b'.repeat(64) };
      case 'schedule': return { now: Math.floor(Date.now() / 1000), due: false, next_sync_at: Math.floor(Date.now() / 1000) + 86400, receive_requests: [] };
      case 'sync': return { mailbox: { accepted: [] } };
      case 'mailbox': return { accepted: [], refused: [], waiting: [] };
      case 'coins': return L.coins;
      case 'participations': case 'channels': case 'channel_sync': case 'claims': return [];
      default: return null;
    }
  };
  return L;
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
async function advance(ms) { for (let t = 0; t < ms; t += 100) { mock.timers.tick(100); await flush(); } }
async function settle(p, ms = 120_000) {
  let answer;
  p.then((v) => { answer = v; });
  for (let t = 0; t < ms && answer === undefined; t += 100) { mock.timers.tick(100); await flush(); }
  assert.notEqual(answer, undefined, 'the host answered');
  return answer;
}

// A test of the host, opened for wallet W in default mode, its own boards held quiet.
function hosted(name, f, options) {
  test(name, async () => {
    const saved = { info: console.info, warn: console.warn, log: console.log };
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
    try {
      const L = library(options);
      const storage = new Map();
      let listener = null;
      globalThis.localStorage = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) };
      globalThis.chrome = { runtime: { id: 'test', onMessage: { addListener: (x) => { listener = x; } }, sendMessage: async (m) => (m?.method === 'wallet.check' ? { ok: true } : undefined) } };
      globalThis.Worker = class {
        constructor() { this.chain = Promise.resolve(); }
        postMessage({ id, op, args }) {
          this.chain = this.chain.then(() => new Promise((done) => setTimeout(async () => {
            const value = op === 'exists' ? true : op === 'run' ? { result: L.run(args.command, args.args || {}) } : true;
            if (op === 'run') await L.held(args.command);
            this.onmessage({ data: { id, ok: true, value } });
            done();
          }, 5)));
        }
        terminate() {}
      };
      for (const k of ['info', 'warn', 'log']) console[k] = () => {};
      await import('../offscreen-leaves.js?composer=' + Math.random());
      const ask = (op, args) => new Promise((ok) => listener({ scope: 'leaf', op, args }, { id: 'test' }, ok));
      const open = async () => {
        assert.equal((await settle(ask('start', { mnemonic: 'test phrase', ...W, defaultMode: true, defaultModeAt: 1 }))).ok, true);
        await settle(ask('defaults', { on: true, at: 2, quietUntil: Date.now() + 3_600_000 }));
      };
      const bring = (over = {}) => ask('bringIn', { ...W, id: 'job1', asset: A, want: '500', until: Date.now() + 600_000, since: Date.now(), ...over });
      const count = (command) => L.calls.filter((c) => c.command === command).length;
      const moves = async () => (await ask('status', {})).value.diag.moves;
      // Until the library has been asked `command` `n` times.
      const asked = async (command, n = 1) => { for (let t = 0; t < 30_000 && count(command) < n; t += 5) { mock.timers.tick(5); await flush(); } assert.ok(count(command) >= n, command + ' asked'); };
      await f({ L, ask, open, bring, count, storage, moves, asked });
      await settle(ask('stop', {}));
    } finally { mock.timers.reset(); Object.assign(console, saved); }
  });
}

hosted('a move in boards what is on the chain, and its fee is kept for this wallet', async ({ open, bring, count, storage }) => {
  await open();
  let r = await settle(bring());
  while (r.ok && !r.value.done) r = await settle(bring());
  assert.ok(r.value.value.boarded, JSON.stringify(r));
  assert.equal(count('board'), 1);
  const kept = JSON.parse(storage.get('swk.leaves.moves.w1'));
  assert.equal(kept[A][0].fee, '1');
  assert.equal(kept[A][0].spent, '1000');
});

hosted('a move asked for another wallet or session is refused, unsent', async ({ open, bring, ask, count }) => {
  await open();
  for (const over of [{ tag: 'w2' }, { generation: 'g2' }, { generation: undefined }]) {
    const r = await settle(bring(over));
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'stopped');
    assert.equal((await settle(ask('release', { ...W, ...over, asset: A, leaves: ['c1'] }))).ok, false);
  }
  assert.equal(count('board'), 0);
  assert.equal(count('plan_release'), 0);
});

hosted('a lock ends a waiting move: nothing is boarded in the wallet opened next', async ({ L, ask, open, bring, count }) => {
  await open();
  assert.equal((await settle(bring())).value.done, false);
  await settle(ask('stop', {}));
  await open();
  L.onchain = 1000n;
  await advance(60_000);
  assert.equal(count('board'), 0);
}, { onchain: 0n });

for (const [how, end] of [
  ['a move nobody asks after any more (the popup closed) ends', async () => {}],
  ['a move told to stop ends', async (ask) => { assert.equal((await settle(ask('bringStop', { ...W, id: 'job1' }))).value.stopped, true); }],
]) {
  hosted(how, async ({ L, ask, open, bring, count }) => {
    await open();
    assert.equal((await settle(bring())).value.done, false);
    await end(ask);
    await advance(30_000);
    L.onchain = 1000n;
    await advance(60_000);
    assert.equal(count('board'), 0);
  }, { onchain: 0n });
}

hosted('planned coins are released through the next round', async ({ ask, open, count }) => {
  await open();
  const r = await settle(ask('release', { ...W, asset: A, leaves: ['c1'] }));
  assert.deepEqual(r.value, { releasing: 1, asset: A });
  await advance(10_000);
  assert.equal(count('plan_release'), 1);
  assert.ok(count('sync') >= 1);
});

hosted('the facts say opening until the wallet has synced once, and are this wallet’s', async ({ ask, open }) => {
  assert.deepEqual((await settle(ask('chainFacts', W))).value, { open: false, restoring: false });
  assert.equal((await settle(ask('start', { mnemonic: 'test phrase', ...W, defaultMode: false, defaultModeAt: 1 }))).ok, true);
  assert.equal((await settle(ask('chainFacts', W))).value.restoring, true);
  await advance(30_000);
  const f = (await settle(ask('chainFacts', W))).value;
  assert.equal(f.restoring, false);
  assert.equal(f.balance.sequentia_onchain[A], '1000');
  assert.equal((await settle(ask('chainFacts', { ...W, tag: 'w2' }))).ok, false);
});

// ---- called off: nothing is boarded, nothing is left behind ----
const stopJob = (ask) => settle(ask('bringStop', { ...W, id: 'job1' }));

for (const [how, end] of [
  ['told to stop', (ask) => stopJob(ask)],
  ['whose wallet was locked', (ask) => settle(ask('stop', {}))],
]) {
  hosted(`a move ${how} during board_quote never boards`, async ({ L, ask, open, bring, count, moves, asked }) => {
    await open();
    const answer = L.gate('board_quote', 2);
    const first = bring();
    await asked('board_quote', 2);
    const ended = end(ask);
    await flush();
    answer();
    await ended;
    await settle(first);
    await advance(2_000);
    assert.equal(count('board'), 0);
    const m = await moves();
    assert.deepEqual([m.waiting, m.locks, m.sleeping], [0, 0, 0]);
  });
}

hosted('a board still waiting in line when its move is told to stop is never sent', async ({ L, ask, open, bring, count, moves, asked }) => {
  await open();
  const quote = L.gate('board_quote', 2);
  const other = L.gate('address');
  const first = bring();
  await asked('board_quote', 2);
  // A person's command takes its place in line ahead of the board.
  const ahead = ask('run', { command: 'address', args: {}, paying: true, person: true });
  await flush();
  quote();
  await asked('address');
  assert.equal((await stopJob(ask)).value.stopped, true);
  other();
  await settle(ahead);
  await settle(first);
  await advance(5_000);
  assert.equal(count('board'), 0);
  const m = await moves();
  assert.deepEqual([m.waiting, m.locks, m.sleeping], [0, 0, 0]);
});

for (const [how, end] of [
  ['told to stop', (ask) => ask('bringStop', { ...W, id: 'job1' })],
  ['whose wallet was locked', (ask) => ask('stop', {})],
  ['whose wallet was started again', (ask) => ask('start', { mnemonic: 'test phrase', ...W, defaultMode: true, defaultModeAt: 1 })],
]) {
  hosted(`a sleeping move ${how} wakes at once`, async ({ ask, open, bring, count, moves }) => {
    await open();
    assert.equal((await settle(bring())).value.done, false);
    assert.equal((await moves()).sleeping, 1);
    const ended = end(ask);
    await flush();   // no time passes
    const m = await moves();
    assert.deepEqual([m.waiting, m.locks, m.sleeping], [0, 0, 0]);
    await settle(ended);
    assert.equal(count('board'), 0);
  }, { onchain: 0n });
}

hosted('a release under way when the wallet is started again does not stay on', async ({ L, ask, open, count }) => {
  L.coins = [{ leaf_id: 'c1', asset: A, state: 'live' }, { leaf_id: 'c2', asset: A, state: 'live' }];
  await open();
  const releasing = async () => (await ask('status', {})).value.releasing;
  const release = async (leaves, over = {}) => (await settle(ask('release', { ...W, ...over, asset: A, leaves }))).value;
  await release(['c1']);
  await advance(5_000);
  assert.deepEqual((await releasing()).coins, ['c1']);
  for (const [n, generation] of [[2, 'g1'], [3, 'g2']]) {
    assert.equal((await settle(ask('start', { mnemonic: 'test phrase', tag: W.tag, generation, defaultMode: true, defaultModeAt: 1 }))).ok, true);
    assert.equal(await releasing(), null);
    assert.deepEqual(await release(['c2'], { generation }), { releasing: 1, asset: A });
    // The replaced release ends without clearing the one that replaced it.
    await advance(30_000);
    assert.deepEqual((await releasing()).coins, ['c2']);
    assert.equal(count('plan_release'), n);
  }
});

// ---- ended moves are kept a while, then dropped ----
hosted('a move nobody asks after ends and is dropped by itself', async ({ open, bring, moves }) => {
  await open();
  assert.equal((await settle(bring())).value.done, false);
  await advance(10_000);
  let m = await moves();
  assert.deepEqual([m.waiting, m.jobs, m.kept, m.sleeping], [0, 1, 1, 0]);
  await advance(61_000);
  m = await moves();
  assert.deepEqual([m.jobs, m.kept], [0, 0]);
}, { onchain: 0n });

hosted('an ended move asked again is answered, not started again, until it is dropped', async ({ open, bring, count, moves }) => {
  await open();
  let r = await settle(bring());
  while (r.ok && !r.value.done) r = await settle(bring());
  assert.deepEqual((await settle(bring())).value, r.value);
  assert.equal(count('board'), 1);
  await advance(61_000);
  assert.equal((await moves()).jobs, 0);
});

hosted('a move told to stop before it began never begins', async ({ ask, open, bring, count, moves }) => {
  await open();
  assert.equal((await stopJob(ask)).value.stopped, false);
  assert.deepEqual((await settle(bring())).value, { done: true, value: null });
  assert.equal(count('board'), 0);
  await advance(61_000);
  const m = await moves();
  assert.deepEqual([m.jobs, m.kept], [0, 0]);
});

for (const [how, end] of [
  ['closing the wallet', (ask) => ask('stop', {})],
  ['starting the wallet again', (ask) => ask('start', { mnemonic: 'test phrase', ...W, defaultMode: true, defaultModeAt: 1 })],
]) {
  hosted(`ended moves are capped, and ${how} clears their timers`, async ({ ask, open, moves }) => {
    await open();
    for (let i = 0; i < 40; i++) await settle(ask('bringStop', { ...W, id: 'job' + i }));
    let m = await moves();
    assert.deepEqual([m.jobs, m.kept], [32, 32]);
    await settle(end(ask));
    m = await moves();
    assert.deepEqual([m.jobs, m.kept], [0, 0]);
  });
}

hosted('a move cancelled during coverReceiveKeys stops handing keys immediately', async ({ L, ask, open, bring, count, asked, moves }) => {
  await open();
  await settle(ask('scan', { scan: 30 }));
  const releaseAddr = L.gate('address', 1);
  const first = bring();
  await asked('address', 1);
  await settle(stopJob(ask));
  releaseAddr();
  await settle(first);
  await advance(500);
  assert.equal(count('address'), 1, 'remaining 9 address calls must not run after cancel');
  assert.equal(count('board'), 0, 'board must not run after cancel');
  const m = await moves();
  assert.equal(m.waiting, 0);
});
