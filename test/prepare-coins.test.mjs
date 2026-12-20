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
    onchain: async (a) => (over.have || {})[a] ?? 0n,
    quote: async (a, n) => { log.push(['quote', a, n]); return over.noQuote ? null : { fee: over.fee === undefined ? { asset: a, atoms: '7' } : over.fee }; },
    short: (a, n) => 'short ' + a.slice(0, 2) + ' ' + n,
    approve: async (x) => { log.push(['approve', x]); if (over.reject) throw new Error('the user rejected the request'); },
    move: async (a, n) => { log.push(['move', a, n]); },
    wait: async (needs) => { log.push(['wait', needs]); if (over.timeout) throw new Error('not yet'); },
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
