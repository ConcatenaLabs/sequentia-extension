// The popup's side of the default composer's hooks (src/composer-hooks.js, sequentia-extension#207).
//   node --test test/composer-hooks.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeComposerHooks, OPEN_MOST_MS } from '../src/composer-hooks.js';
import { tradeLife } from '../src/trade-lifecycle.js';
import { walletStopped, WALLET_STOPPED } from '../src/wallet-stopped.js';
import { createMoveLedger, MOVES_KEY } from '../vendor/trade-chain.js';
import { DEFAULT_WORDS, settleMinutesOf } from '../vendor/default-arca.js';

const A = 'aa'.repeat(32);
const INFO = { anchor_depth: 0, server_info: { assets: [{ asset: A, min_leaf: '10' }] } };
const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; };
const facts = (over = {}) => ({ joined: true, open: true, restoring: false, info: INFO,
  balance: { arca: { [A]: { live: '100', pending: '40' } }, sequentia_onchain_frozen: { [A]: '50' } },
  onchain: { [A]: '1000' }, less: { [A]: '900' }, margin: { [A]: '5' }, ...over });

function hooksWith(answer, over = {}) {
  const asked = [];
  const life = tradeLife();
  let clock = 0;
  const hooks = makeComposerHooks({
    trpc: (method, params = {}) => life.run(() => { asked.push({ method, params }); return answer(method, params); }),
    life, tag: 'w1', store: memory(), assets: () => [A, 'BTC'], held: () => 1100n,
    now: () => clock, sleep: async (ms) => { clock += ms; }, newId: () => 'job1', ...over,
  });
  return { hooks, asked, life };
}

test('chain: what the chain holds, what moves, the margin, the frozen part and the wait', async () => {
  const { hooks } = hooksWith(() => facts());
  assert.deepEqual(await hooks.engine.chain(A), { atoms: 900n, movable: 850n, margin: 5n, minutes: Math.max(5, settleMinutesOf(INFO)), stays: null, frozen: 50n });
});

test('chain: none in developer mode or for a restricted asset, and nothing is asked', async () => {
  for (const over of [{ devMode: () => true }, { isOampAsset: () => true }]) {
    const { hooks, asked } = hooksWith(() => facts(), over);
    assert.equal(await hooks.engine.chain(A), null);
    assert.equal(asked.length, 0);
  }
});

test('chain: an asset the operator takes none of stays where it is', async () => {
  const { hooks } = hooksWith(() => facts({ info: { server_info: { assets: [] } } }));
  const c = await hooks.engine.chain(A);
  assert.equal(c.movable, 0n);
  assert.equal(c.stays, 'unserved');
});

test('onItsWay counts what is arriving, and the composer’s held leaves it out', async () => {
  const { hooks } = hooksWith(() => facts());
  assert.equal(hooks.composer.onItsWay(A), 0n, 'nothing before the first read');
  await hooks.refresh();
  assert.equal(hooks.composer.onItsWay(A), 40n);
  assert.equal(hooks.composer.onItsWay('BTC'), 0n);
  assert.equal(hooks.composer.held(A), 1060n);
});

test('restoring follows the last facts', async () => {
  let restoring = true;
  const { hooks } = hooksWith(() => facts({ restoring }));
  assert.equal(hooks.engine.restoring(), false);
  await hooks.refresh();
  assert.equal(hooks.engine.restoring(), true);
  restoring = false;
  await hooks.refresh();
  assert.equal(hooks.engine.restoring(), false);
});

test('movedFees reads this wallet’s move ledger alone', async () => {
  const store = memory();
  createMoveLedger({ store, tag: () => 'w1', now: () => 10 }).noteMove(A, { fee: '3', spent: '100' });
  createMoveLedger({ store, tag: () => 'w2', now: () => 10 }).noteMove(A, { fee: '7', spent: '100' });
  assert.ok(store.getItem(MOVES_KEY + '.w1'));
  const { hooks } = hooksWith(() => facts(), { store, now: () => 20 });
  assert.equal(hooks.engine.movedFees(A, 0), 3n);
});

test('release asks the service worker for the planned coins', async () => {
  const { hooks, asked } = hooksWith(() => ({ releasing: 1, asset: A }));
  assert.deepEqual(await hooks.engine.release(A, ['c1']), { releasing: 1, asset: A });
  assert.deepEqual(asked, [{ method: 'default.leafRelease', params: { asset: A, leaves: ['c1'] } }]);
});

test('bringIn polls one job until it ends', async () => {
  let polls = 0;
  const { hooks, asked } = hooksWith((m) => (m === 'default.bringIn' ? (++polls < 3 ? { done: false } : { done: true, value: { already: true } }) : facts()));
  assert.deepEqual(await hooks.engine.bringIn(A, 500n, { until: 1000, since: 1 }), { already: true });
  assert.equal(polls, 3);
  assert.deepEqual(asked[0].params, { id: 'job1', asset: A, want: '500', until: 1000, since: 1 });
});

test('bringIn: the trade no longer waiting stops the job', async () => {
  let waiting = true;
  const { hooks, asked } = hooksWith((m) => { if (m === 'default.bringIn') waiting = false; return { done: false }; });
  assert.equal(await hooks.engine.bringIn(A, 500n, { stop: () => !waiting }), null);
  assert.deepEqual(asked.map((a) => a.method), ['default.bringIn', 'default.bringStop']);
});

test('bringIn ends at once, and asks no more, after a lock or another wallet', async () => {
  for (const end of ['refusal', 'stop']) {
    let polls = 0;
    const h = hooksWith(() => { polls++; if (end === 'refusal') throw walletStopped(); h.life.stop(); return { done: false }; });
    assert.equal(await h.hooks.engine.bringIn(A, 500n, {}), null);
    assert.equal(polls, 1);
  }
});

test('opening waits for the restore in default mode’s words', async () => {
  let reads = 0;
  const said = [];
  const { hooks } = hooksWith(() => { reads++; return facts(reads === 1 ? { open: false } : reads === 2 ? { restoring: true } : {}); });
  assert.equal(await hooks.composer.opening((t) => said.push(t)), null);
  assert.deepEqual(said, [DEFAULT_WORDS.waitOpening, DEFAULT_WORDS.finding]);
});

test('opening says why when the wallet does not open, or the service does not answer', async () => {
  const shut = hooksWith(() => facts({ open: false }));
  assert.equal(await shut.hooks.composer.opening(() => {}), DEFAULT_WORDS.stillOpening);
  assert.ok(shut.asked.length <= OPEN_MOST_MS / 1000 + 2);
  const gone = hooksWith(() => facts({ restoring: true, unreachable: true }));
  assert.equal(await gone.hooks.composer.opening(() => {}), DEFAULT_WORDS.findingStalledPay);
});

test('opening is cancelled by a lock or the composer let go of', async () => {
  const h = hooksWith(() => facts({ open: false }));
  assert.equal(await h.hooks.composer.opening(() => { h.life.stop(); }), WALLET_STOPPED);
  assert.equal(h.asked.length, 1);
});

test('the popup names the wallet in every request, and the service worker checks it', () => {
  const popup = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
  assert.match(popup, /const trpc = \(method, params = \{\}\) => life\.run\(\(\) => rpc\(method, \{ \.\.\.params, tag, generation \}\)\);/);
  assert.match(popup, /makeComposerHooks\(\{\s*trpc, life, tag,/);
  const hooks = readFileSync(new URL('../src/composer-hooks.js', import.meta.url), 'utf8');
  assert.doesNotMatch(hooks, /\brpc\(|chrome\./);
  const bg = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  for (const m of ['chainFacts', 'bringIn', 'bringStop', 'leafRelease']) {
    const body = bg.slice(bg.indexOf(`'default.${m}': async`)).split('\n').slice(0, 8).join('\n');
    assert.match(body, /tag, generation \}/, m);
  }
});
