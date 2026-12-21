// A wallet changed while the composer's facts are read (background.js 'default.chainFacts',
// src/leaves.js chainFacts and onchainLess, src/engine.js ensureOpen and balances;
// sequentia-extension#207): the read is refused, and no wallet's board records are touched.
//   node --test test/chain-facts-switch.test.mjs
import './helpers/chrome-stub.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as leaves from '../src/leaves.js';
import { walletGeneration, walletGuard, checkWallet, invalidateWallet } from '../src/wallet-lifecycle.js';
import { isWalletStopped, walletStopped } from '../src/wallet-stopped.js';

const A = 'aa'.repeat(32);
const source = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const between = (text, from, to) => {
  const a = text.indexOf(from), b = text.indexOf(to, a);
  assert.ok(a >= 0 && b > a, from);
  return text.slice(a, b);
};

// The handler itself, over what this test gives it.
const handler = (engine) => {
  const body = between(source('background.js'), "'default.chainFacts':", '// A move in for a waiting trade').replace("'default.chainFacts':", '').trim().replace(/,$/, '');
  return new Function('engine', 'leaves', 'A', 'feeMarginAtoms', 'walletGuard', 'checkWallet', 'return ' + body)(
    engine, leaves, { feeRateFor: () => 1 }, () => 1n, walletGuard, checkWallet);
};

const record = () => ({ spent: '10', below: '0', at: Date.now(), txid: 'b'.repeat(64) });
const sums = () => ({ w1: { boards: { [A]: record() } }, w2: { boards: { [A]: record() } } });
const stored = async () => (await chrome.storage.local.get('ext.leaves.sum'))['ext.leaves.sum'];
const switchWallet = async () => { await chrome.storage.local.set({ 'ext.walletTag': 'w2' }); await invalidateWallet(); };

// Wallet w1 open, both wallets with a board kept; `at(step)` runs at each wait.
async function world(at = async () => {}) {
  const before = sums();
  await chrome.storage.local.set({ 'ext.walletTag': 'w1', 'ext.leaves.sum': before, 'ext.leaves.byWallet': { w1: { server: 's' }, w2: { server: 's' } } });
  await chrome.storage.session.set({ 'ext.session.mnemonic': 'test phrase' });
  await invalidateWallet();
  const generation = walletGeneration();
  chrome.runtime.getContexts = async () => [{}];
  chrome.runtime.sendMessage = async (m) => {
    if (m?.scope === 'oln') return { version: chrome.runtime.getManifest().version };
    if (m?.scope !== 'leaf') return;
    await at(m.op);
    return { ok: true, value: m.op === 'status' ? { open: true, tag: 'w1', generation } : { open: true, balance: {}, info: {} } };
  };
  const engine = {
    ensureOpen: async () => { await at('ensureOpen'); return true; },
    balances: async () => { await at('balances'); return { scanned: true }; },
    availableFor: () => 100n,
    seqTxHeld: () => true,   // the board is seen: its record is one to forget
  };
  return { before, run: () => handler(engine)({ assets: [A], tag: 'w1', generation }) };
}

test('with no change of wallet, only its own board record is forgotten', async () => {
  const { before, run } = await world();
  assert.equal((await run()).less[A], '100');
  assert.deepEqual(await stored(), { w1: { boards: {} }, w2: before.w2 });
});

for (const step of ['status', 'chainFacts', 'ensureOpen', 'balances']) {
  test(`a wallet changed during ${step}: refused, and no record touched`, async () => {
    const { before, run } = await world(async (s) => { if (s === step) await switchWallet(); });
    await assert.rejects(run(), isWalletStopped);
    assert.deepEqual(await stored(), before);
  });
}

test('a wallet changed while the board records are read: refused, and no record touched', async () => {
  const { before, run } = await world();
  const get = chrome.storage.local.get;
  chrome.storage.local.get = async (key) => {
    const v = await get(key);
    if (key === 'ext.leaves.sum') { chrome.storage.local.get = get; await switchWallet(); }
    return v;
  };
  try { await assert.rejects(run(), isWalletStopped); } finally { chrome.storage.local.get = get; }
  assert.deepEqual(await stored(), before);
});

test('onchainLess reads the captured wallet’s records, whatever is open now', async () => {
  const { before } = await world();
  await chrome.storage.local.set({ 'ext.walletTag': 'w2' });
  await leaves.onchainLess(A, 100n, () => true, { tag: 'w1' });
  assert.deepEqual(await stored(), { w1: { boards: {} }, w2: before.w2 });
});

test('the engine opens and reads nothing for a wallet no longer open', async () => {
  const engine = source('src/engine.js');
  const fn = (name, to) => between(engine, `export async function ${name}(`, to).replace('export ', '');
  let current = true;
  const done = [];
  const guard = () => current;
  const ensureOpen = new Function('walletStopped', 'ensureWasm', 'sessionMnemonic', 'openFromPhrase', 'wollet', `return ${fn('ensureOpen', '\nexport async function openFromPhrase')}`)(
    walletStopped, async () => {}, async () => { current = false; return 'phrase'; }, async () => done.push('opened'), null);
  await assert.rejects(ensureOpen(guard), isWalletStopped);
  current = true;
  const balances = new Function('walletStopped', 'stGet', 'wollet', 'scannedOnce', 'serializeBalances', `return ${fn('balances', '\nexport function availableFor')}`)(
    walletStopped, async () => { current = false; return { seq: {} }; }, {}, false, () => ({}));
  await assert.rejects(balances(guard), isWalletStopped);
  assert.deepEqual(done, []);
});

test('openFromPhrase checks guard after ensureWasm and before mutating wallet state or rememberWallet', async () => {
  const engine = source('src/engine.js');
  const openBody = between(engine, 'export async function openFromPhrase(', '\n// Validate a mnemonic');
  assert.match(openBody, /await ensureWasm\(\);\s*check\(\);/);
  let current = true;
  let mutated = false;
  const openFromPhrase = new Function('walletStopped', 'ensureWasm', 'Mnemonic', 'Signer', 'Wollet', 'BtcWallet', 'rememberWallet', 'restoreWolletState', 'restoreDropped', 'stGet', 'tagOf', 'onWalletChange', 'walletChanged', 'network', 'T4_API', '_syncGuard', '_ownTxRing',
    `let _walletGen = 0, signer = null, mnemonic = null, wollet = null, creditW = null, creditsOn = false, btcW = null, addrIndex = null, scannedOnce = false, _cacheRestored = false, _cachePersisted = false, _syncing = null;\nreturn ${openBody.replace('export ', '')}`)(
    walletStopped,
    async () => { current = false; },
    function () { mutated = true; },
    function () { mutated = true; },
    function () { mutated = true; },
    function () { mutated = true; },
    async () => { mutated = true; },
    async () => { mutated = true; },
    async () => { mutated = true; },
    async () => null,
    () => 'w1',
    () => {}, () => {}, null, null, { reset() {} }, [],
  );
  await assert.rejects(openFromPhrase('test phrase', () => current), isWalletStopped);
  assert.equal(mutated, false, 'stale guard after ensureWasm must never construct or mutate wallet state');
});
