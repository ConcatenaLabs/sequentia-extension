// prepareCoins (#170): coins a site can spend from getUtxos. Behavioral tests of src/prepare-coins.js
// with the wallet's parts stubbed, and of the router's listing and gating.
//   node --test test/prepare-coins.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prepareCoins, readCoins, MAX_COINS } from '../src/prepare-coins.js';

const A = 'a'.repeat(64), B = 'b'.repeat(64);
function deps(over = {}) {
  const log = [];
  const d = {
    log,
    same: true,
    waited: false,
    isSameWallet: async () => d.same,
    // once the wait has passed, the chain holds what was asked (unless a test says what it holds then)
    onchain: async (a) => (d.waited && over.after ? over.after[a] : d.waited ? 10n ** 30n : (over.have || {})[a]) ?? 0n,
    quote: async (a, n) => { log.push(['quote', a, n]); return over.noQuote ? null : { fee: over.fee === undefined ? { asset: a, atoms: '7' } : over.fee }; },
    short: (a, n) => 'short ' + a.slice(0, 2) + ' ' + n,
    approve: async (x) => { log.push(['approve', x]); if (over.reject) throw new Error('the user rejected the request'); },
    move: async (a, n) => { log.push(['move', a, n]); if (over.onMove) await over.onMove(d, a, n); if (over.failMove === a) throw new Error('boom ' + a.slice(0, 2)); },
    wait: async (needs, same) => { log.push(['wait', needs]); if (over.onWait) await over.onWait(d, same); if (over.timeout) throw new Error('not yet'); d.waited = true; },
  };
  return d;
}

test('the router lists prepareCoins, serves it connected and unlocked, and the title is plain', () => {
  const r = readFileSync(new URL('../src/provider-router.js', import.meta.url), 'utf8');
  const caps = r.slice(r.indexOf("case 'getCapabilities'"), r.indexOf("case 'getCapabilities'") + 800);
  assert.match(caps, /'prepareCoins'/);
  const c = r.slice(r.indexOf("case 'prepareCoins': {"));
  assert.match(c.slice(0, 400), /requireUnlockedAndConnected\(origin\)/);
  assert.match(readFileSync(new URL('../approval/approval.js', import.meta.url), 'utf8'), /prepareCoins: '/);
  const words = r.slice(r.indexOf('function prepareCoinsDeps'), r.indexOf('// ---- the method table'));
  assert.ok(!/\b(ark|leaf|leaves|offboard)\b/i.test(words.replace(/leaves\.|'offboard[_a-z]*'|\[prepareCoins\]|ensureOpenOrThrow/g, '')), 'no protocol words in what the person reads');
});

test('input is read strictly', () => {
  for (const bad of [undefined, null, [], 'x', {}, [null], [{}], [{ asset: A }], [{ amount: '1' }],
    [{ asset: 'zz', amount: '1' }], [{ asset: A.slice(1), amount: '1' }], [{ asset: 5, amount: '1' }],
    [{ asset: A, amount: '0' }], [{ asset: A, amount: '-1' }], [{ asset: A, amount: 0 }], [{ asset: A, amount: -3 }],
    [{ asset: A, amount: 1.5 }], [{ asset: A, amount: '1.5' }], [{ asset: A, amount: '1e3' }], [{ asset: A, amount: ' 1' }],
    [{ asset: A, amount: null }], [{ asset: A, amount: true }], [{ asset: A, amount: '' }], [{ asset: A, amount: 'x'.repeat(40) }],
    [{ asset: A, amount: '1' }, 7], Array.from({ length: MAX_COINS + 1 }, () => ({ asset: A, amount: '1' }))]) {
    assert.throws(() => readCoins(bad), /coins|asset|amount/, JSON.stringify(bad)?.slice(0, 60));
  }
  assert.deepEqual(readCoins([{ asset: A.toUpperCase(), amount: 5 }, { asset: B, amount: '2' }, { asset: A, amount: '3' }]),
    [{ asset: A, atoms: 8n }, { asset: B, atoms: 2n }]);
});

test('bad input asks and moves nothing', async () => {
  const d = deps();
  await assert.rejects(prepareCoins([{ asset: A, amount: '0' }], 'https://s', d), /positive/);
  await assert.rejects(prepareCoins([], 'https://s', d), /coins must be/);
  assert.deepEqual(d.log, []);
});

test('coins already on the chain: answered at once, no quote, no approval, no move', async () => {
  const d = deps({ have: { [A]: 100n, [B]: 5n } });
  assert.deepEqual(await prepareCoins([{ asset: A, amount: '100' }, { asset: B, amount: '5' }], 'https://s', d), { moved: [] });
  assert.deepEqual(d.log, []);
});

test('coins missing: quoted, then asked with amount and fee, then moved, then waited for', async () => {
  const d = deps({ have: { [A]: 40n } });
  const r = await prepareCoins([{ asset: A, amount: '100' }, { asset: B, amount: '5' }], 'https://s', d);
  assert.deepEqual(r, { moved: [{ asset: A, amount: '60' }, { asset: B, amount: '5' }] });
  const kinds = d.log.map((x) => x[0]);
  assert.deepEqual(kinds, ['quote', 'quote', 'approve', 'move', 'move', 'wait']);
  const ask = d.log.find((x) => x[0] === 'approve')[1];
  assert.equal(ask.site, 'https://s');
  assert.deepEqual(ask.shortfalls.map((s) => [s.asset, s.atoms, s.fee.atoms]), [[A, 60n, 7n], [B, 5n, 7n]]);
  assert.deepEqual(d.log.find((x) => x[0] === 'wait')[1], [{ asset: A, atoms: 100n }, { asset: B, atoms: 5n }]);
});

test('a rejection moves nothing', async () => {
  const d = deps({ reject: true });
  await assert.rejects(prepareCoins([{ asset: A, amount: '1' }], 'https://s', d), /the user rejected the request/);
  assert.ok(!d.log.some((x) => x[0] === 'move' || x[0] === 'wait'));
});

test('no way to move (developer mode, nothing held elsewhere): refused with the shortfall, before any window', async () => {
  const d = deps({ noQuote: true, have: { [A]: 1n } });
  await assert.rejects(prepareCoins([{ asset: A, amount: '4' }], 'https://s', d), /short aa 3/);
  assert.deepEqual(d.log.map((x) => x[0]), ['quote']);
  assert.ok(!d.log.some((x) => x[0] === 'approve' || x[0] === 'move'));
});

test('a quote that fails stops before the window; no fee line when none is quoted; a timeout is said', async () => {
  const f = deps(); f.quote = async () => { throw new Error('cannot be made now'); };
  await assert.rejects(prepareCoins([{ asset: A, amount: '1' }], 's', f), /cannot be made now/);
  assert.ok(!f.log.some((x) => x[0] === 'approve'));
  const n = deps({ fee: null });
  await prepareCoins([{ asset: A, amount: '1' }], 's', n);
  assert.equal(n.log.find((x) => x[0] === 'approve')[1].shortfalls[0].fee, null);
  const t = deps({ timeout: true });
  await assert.rejects(prepareCoins([{ asset: A, amount: '1' }], 's', t), /not yet/);
  // and the lock is released afterwards
  await prepareCoins([{ asset: A, amount: '1' }], 's', deps());
});

test('a second request while one waits is refused, not queued', async () => {
  let release;
  const slow = deps(); slow.approve = () => new Promise((r) => { release = r; });
  const first = prepareCoins([{ asset: A, amount: '1' }], 's', slow);
  await new Promise((r) => setImmediate(r));
  await assert.rejects(prepareCoins([{ asset: A, amount: '1' }], 's', deps()), /another request/);
  release(); await first;
});

const later = () => prepareCoins([{ asset: A, amount: '1' }], 's', deps());

test('a lock or a switch during approval aborts before any move and frees the lock', async () => {
  const d = deps(); d.approve = async () => { d.log.push(['approve']); d.same = false; };
  await assert.rejects(prepareCoins([{ asset: A, amount: '1' }, { asset: B, amount: '1' }], 's', d), /locked, switched or disconnected before anything moved/);
  assert.ok(!d.log.some((x) => x[0] === 'move' || x[0] === 'wait'));
  await later();
});

test('a wallet already gone before the quote is refused without a quote', async () => {
  const d = deps(); d.same = false;
  await assert.rejects(prepareCoins([{ asset: A, amount: '1' }], 's', d), /before anything moved/);
  assert.deepEqual(d.log, []);
  await later();
});

test('a switch between two moves stops the second and says some coins moved', async () => {
  const d = deps({ onMove: async (x) => { x.same = false; } });
  await assert.rejects(prepareCoins([{ asset: A, amount: '1' }, { asset: B, amount: '1' }], 's', d), (e) => /nothing more was moved/.test(e.message) && !/Nothing was spent/.test(e.message));
  assert.equal(d.log.filter((x) => x[0] === 'move').length, 1);
  await later();
});

test('a lock or switch while polling aborts at once, frees the lock, and reads no balance after', async () => {
  let reads = 0, polls = 0;
  const d = deps();
  // the wait polls the way the router does: ask `same` first on every pass
  d.wait = async (needs, same) => {
    d.log.push(['wait', needs]);
    for (;;) {
      polls++;
      if (!(await same())) throw new Error('nothing more was moved (locked, switched or disconnected)');
      if (polls === 2) d.same = false;
      if (polls > 5) throw new Error('kept polling');
    }
  };
  d.onchain = async () => { reads++; return 0n; };
  const t0 = Date.now();
  await assert.rejects(prepareCoins([{ asset: A, amount: '1' }], 's', d), /nothing more was moved/);
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(polls, 3); // gone after the second pass, refused on the very next
  const after = reads;
  await later();
  assert.ok(reads >= after);
  assert.equal(d.log.filter((x) => x[0] === 'wait').length, 1);
});

test('the router checks the wallet on every poll, before the sync, and binds the tag before quoting', () => {
  const r = readFileSync(new URL('../src/provider-router.js', import.meta.url), 'utf8');
  assert.match(r, /isSameWallet: async \(\) => !!\(await sessionMnemonic\(\)\) && \(await walletTag\(\)\) === originTag && \(await perms\.isConnected\(origin\)\)/);
  const w = r.slice(r.indexOf('wait: async (needs, same, signal)'), r.indexOf('// ---- the method table'));
  assert.ok(w.indexOf('!(await same())') < w.indexOf('engine.sync()'));
  assert.ok(w.indexOf('!(await same())', w.indexOf('onchainLess')) < w.indexOf('if (ok) return'));
  const c = r.slice(r.indexOf("case 'prepareCoins': {"));
  assert.ok(c.indexOf('const originTag = await walletTag()') < c.indexOf('prepareCoinsFor('));
  assert.match(r, /engine\.addWalletChangeHook\(\(\) => cancelPrepareCoins\(\)\)/);
});

test('asset A moves, asset B fails: partial completion is disclosed, never "Nothing was spent"', async () => {
  const d = deps({ failMove: B });
  await assert.rejects(prepareCoins([{ asset: A, amount: '1' }, { asset: B, amount: '1' }], 's', d),
    (e) => /already moved/.test(e.message) && /Check your balance/.test(e.message) && !/Nothing was spent/i.test(e.message));
  await later();
});

test('a failure on the first asset reports the wallet\'s own nothing-spent sentence', async () => {
  const d = deps({ failMove: A });
  await assert.rejects(prepareCoins([{ asset: A, amount: '1' }, { asset: B, amount: '1' }], 's', d), /boom aa/);
  assert.equal(d.log.filter((x) => x[0] === 'move').length, 1);
});

test('an asset that was enough but is spent during approval fails the full check', async () => {
  // A is short (moved), B was sufficient at first and is gone by the end
  const d = deps({ have: { [A]: 0n, [B]: 5n }, after: { [A]: 10n, [B]: 2n } });
  await assert.rejects(prepareCoins([{ asset: A, amount: '5' }, { asset: B, amount: '5' }], 's', d), /no longer all on the chain/);
  assert.deepEqual(d.log.find((x) => x[0] === 'wait')[1], [{ asset: A, atoms: 5n }, { asset: B, atoms: 5n }]);
  assert.deepEqual(d.log.filter((x) => x[0] === 'move').map((x) => x[1]), [A]);
  await later();
});

test('when every asset is covered at the end it resolves', async () => {
  const d = deps({ have: { [A]: 0n, [B]: 5n }, after: { [A]: 5n, [B]: 5n } });
  assert.deepEqual(await prepareCoins([{ asset: A, amount: '5' }, { asset: B, amount: '5' }], 's', d), { moved: [{ asset: A, amount: '5' }] });
});

// A lock, switch or removal ends a request at once, in real time: not after the 10 s poll sleep.
import { cancelPrepareCoins, sleep } from '../src/prepare-coins.js';

test('cancelling while the poll sleeps frees the slot at once and leaves no timer', async () => {
  const d = deps({ have: { [A]: 0n } });
  d.wait = async (needs, same, signal) => { await sleep(10_000, signal); throw new Error('woke'); };
  const t0 = Date.now();
  const run = prepareCoins([{ asset: A, amount: '5' }], 'site', d);
  await new Promise((r) => setTimeout(r, 50));
  cancelPrepareCoins();
  await assert.rejects(run, /locked, switched or disconnected/);
  assert.ok(Date.now() - t0 < 500, 'ended well under the poll interval');
  // the slot is free: the next call proceeds
  const d2 = deps({ have: { [A]: 0n } });
  assert.deepEqual((await prepareCoins([{ asset: A, amount: '5' }], 'site', d2)).moved, [{ asset: A, amount: '5' }]);
});

test('cancelling while the approval waits withdraws it at once', async () => {
  const d = deps({ have: { [A]: 0n } });
  let sawSignal = null;
  d.approve = (x, signal) => { sawSignal = signal; return new Promise(() => {}); };
  const t0 = Date.now();
  const run = prepareCoins([{ asset: A, amount: '5' }], 'site', d);
  await new Promise((r) => setTimeout(r, 50));
  cancelPrepareCoins();
  await assert.rejects(run, /before anything moved/);
  assert.ok(Date.now() - t0 < 500);
  assert.ok(sawSignal.aborted);
  assert.ok(!d.log.some((e) => e[0] === 'move'), 'nothing moved');
  const d2 = deps({ have: { [A]: 0n } });
  await prepareCoins([{ asset: A, amount: '5' }], 'site', d2);
});

test('cancelling another origin leaves the active one alone; its own origin ends at once', async () => {
  const d = deps({ have: { [A]: 0n } });
  d.approve = (x, signal) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('x'))));
  const run = prepareCoins([{ asset: A, amount: '5' }], 'site', d);
  const settled = run.then(() => 'ok', (e) => e.message);
  await new Promise((r) => setTimeout(r, 50));
  cancelPrepareCoins('other');
  assert.equal(await Promise.race([settled, new Promise((r) => setTimeout(() => r('pending'), 100))]), 'pending');
  const t0 = Date.now();
  cancelPrepareCoins('site');
  assert.match(await settled, /before anything moved/);
  assert.ok(Date.now() - t0 < 500);
});
