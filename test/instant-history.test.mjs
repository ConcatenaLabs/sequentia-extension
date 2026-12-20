// History's rows for payments made and received in seconds, and to an address (#193).
//   node --test test/instant-history.test.mjs
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resetChromeStub } from './helpers/chrome-stub.mjs';
import { forbiddenIn } from '../vendor/user-trade.js';
import { addSent, addArrival, cleanLog, instantRows, viewRow, mergeHistory, ROW_WORDS, INSTANT_KEEP } from '../src/instant-history.js';
import * as dm from '../src/default-mode.js';

const A1 = 'aa'.repeat(32), A2 = 'bb'.repeat(32), TX = 'cc'.repeat(32);
const meta = (a) => ({ ticker: a === A1 ? 'OILX' : 'GOLD', precision: 2 });
const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const store = (k, v) => chrome.storage.local.set({ [k]: v });
const load = async (k) => (await chrome.storage.local.get(k))[k];
const openWallet = async (tag, mode = 'user') => { await store('ext.walletTag', tag); await store('ext.modes', { [tag]: mode }); };

beforeEach(() => resetChromeStub());

test('a payment to a receive code is a sent row the moment it leaves, with its fee', () => {
  const l = addSent([], { asset: A1, atoms: '500', fee: { atoms: '3' } }, 1000);
  assert.equal(l.length, 1);
  assert.deepEqual([l[0].dir, l[0].asset, l[0].atoms, l[0].fee.atoms], ['out', A1, '500', '3']);
  assert.equal(addSent([], { asset: A1, atoms: '0' }), null, 'nothing paid, nothing said');
  assert.equal(addSent([], { asset: '', atoms: '5' }), null);
});

test('a coin the mailbox took in is one received row, once by its leaf id; faucet coins are the same', () => {
  let l = addArrival([], { leaf_id: 'L1', asset: A1, value: '1000', kind: 'claim' }, 5);
  assert.equal(l.length, 1);
  assert.equal(addArrival(l, { leaf_id: 'L1', asset: A1, value: '1000', kind: 'claim' }, 6), null, 'the same coin twice');
  l = addArrival(l, { leaf_id: 'L2', asset: A1, value: '7' }, 7);
  assert.equal(l.length, 2);
  assert.equal(addArrival(l, { leaf_id: 'B', asset: A1, value: '9', kind: 'board' }), null, 'a board is the chain\'s own');
  assert.equal(addArrival(l, { leaf_id: 'C', asset: null, value: '9', kind: 'channel' }), null, 'no asset');
  assert.equal(addArrival(l, { leaf_id: 'D', asset: A1, value: '0' }), null);
});

test('address payments carry their stage: Sending, Sent, Not sent, Did not arrive', () => {
  const pay = (stage, n) => ({ offboard: 'o' + n, asset: A1, atoms: '100', fee: '2', address: 'x', at: n * 1000, stage });
  const rows = instantRows([], [pay('pending', 1), pay('made', 2), pay('not_made', 3), pay('reclaimed', 4)]);
  const v = Object.fromEntries(rows.map((r) => [r.id, viewRow(r, meta)]));
  assert.equal(v.ao1.text, ROW_WORDS.sending);
  assert.equal(v.ao2.text, ROW_WORDS.sent);
  assert.equal(v.ao3.text, 'Not sent');
  assert.equal(v.ao3.sub, 'Nothing left your wallet.');
  assert.equal(v.ao4.text, 'Did not arrive');
  assert.equal(v.ao1.display[0].atoms, '-100');
  assert.equal(v.ao3.display[0].atoms, '100', 'a payment that did not leave takes nothing off');
  assert.equal(v.ao3.moved, false);
  assert.deepEqual(rows.map((r) => r.id), ['ao4', 'ao3', 'ao2', 'ao1'], 'newest first');
});

test('an address payment is shown once its chain transaction is in the chain history', () => {
  const p = { offboard: 'o1', asset: A1, atoms: '100', at: 1, stage: 'made', txid: TX };
  assert.equal(instantRows([], [p], () => false).length, 1);
  assert.equal(instantRows([], [p], (t) => t === TX).length, 0, 'settled: the chain row alone');
  assert.equal(instantRows([], [{ ...p, txid: undefined }], () => true).length, 1, 'no txid known: kept');
});

test('instant rows are set into the chain history by time, without duplicates', () => {
  const chain = [
    { txid: 'u', height: null, timestamp: null, type: 'outgoing' },
    { txid: 'a', height: 9, timestamp: 3000, type: 'incoming' },
    { txid: 'b', height: 5, timestamp: 1000, type: 'outgoing' },
  ];
  const log = [
    { id: 'i1', dir: 'in', at: 4_000_000, asset: A1, atoms: '5' },
    { id: 'i2', dir: 'out', at: 2_000_000, asset: A2, atoms: '5' },
    { id: 'i3', dir: 'in', at: 500_000, asset: A1, atoms: '5' },
  ];
  const out = mergeHistory(chain, instantRows(log, []), meta);
  assert.deepEqual(out.map((r) => r.txid || r.id), ['u', 'i1', 'a', 'i2', 'b', 'i3']);
  assert.equal(new Set(out.map((r) => r.txid || r.id)).size, out.length);
  assert.deepEqual(mergeHistory(chain, [], meta), chain);
  assert.deepEqual(mergeHistory(undefined, [], meta), []);
});

test('the log keeps the latest 500 and a corrupt record is an empty one', () => {
  let l = [];
  for (let i = 0; i < INSTANT_KEEP + 25; i++) l = addArrival(l, { leaf_id: 'L' + i, asset: A1, value: '1' }, i);
  assert.equal(l.length, INSTANT_KEEP);
  assert.equal(l[0].leaf, 'L25');
  for (const bad of [null, undefined, 'x', 7, {}, [null, 3, 'a', { dir: 'in' }, { dir: 'in', asset: A1, atoms: 'zz', at: 1 }]]) assert.deepEqual(cleanLog(bad), []);
  assert.equal(addSent('garbage', { asset: A1, atoms: '1' }, 1).length, 1);
});

test('stored: a sent payment and a coin that arrives are kept per wallet and shown in default mode', async () => {
  await openWallet('w1');
  assert.equal(await dm.noteInstantSent({ asset: A1, atoms: '100' }), true);
  assert.equal(await dm.noteInstantArrival({ leaf_id: 'L1', asset: A2, value: '40', kind: 'claim' }), true);
  assert.equal(await dm.noteInstantArrival({ leaf_id: 'L1', asset: A2, value: '40', kind: 'claim' }), false);
  const out = await dm.withInstantRows([]);
  assert.deepEqual(out.map((r) => r.text).sort(), ['Received', 'Sent']);
  assert.ok(out.every((r) => r.instant && r.txid === null));
});

test('arrivals fired together are all kept', async () => {
  await openWallet('w1');
  await Promise.all([1, 2, 3, 4, 5].map((i) => dm.noteInstantArrival({ leaf_id: 'L' + i, asset: A1, value: String(i) })));
  assert.equal((await dm.withInstantRows([])).length, 5);
});

test('another wallet sees none of the first\'s rows, and removing a wallet clears its own', async () => {
  await openWallet('w1');
  await dm.noteInstantSent({ asset: A1, atoms: '100' });
  await openWallet('w2');
  assert.deepEqual(await dm.withInstantRows([]), [], 'a switched wallet');
  await dm.noteInstantArrival({ leaf_id: 'L9', asset: A1, value: '3' });
  await dm.forgetWallet('w1');
  assert.equal((await load('ext.default.instantHistory')).w1, undefined);
  assert.equal((await dm.withInstantRows([])).length, 1, 'the other wallet keeps its own');
  await dm.forgetWallet('w2');
  await openWallet('w2');
  assert.deepEqual(await dm.withInstantRows([]), []);
});

test('address payments are merged from the wallet\'s own records with their stage', async () => {
  await openWallet('w1');
  await store('ext.default.addressPayments', { w1: [{ offboard: 'o1', asset: A1, atoms: '100', fee: '1', address: 'x', at: 1000, stage: 'not_made' }], w2: [{ offboard: 'o2', asset: A1, atoms: '9', at: 2, stage: 'made' }] });
  const out = await dm.withInstantRows([]);
  assert.deepEqual(out.map((r) => r.text), ['Not sent']);
});

test('developer mode lists the chain\'s rows alone, and corrupt or empty storage never throws', async () => {
  await openWallet('w1', 'developer');
  await dm.noteInstantSent({ asset: A1, atoms: '100' });
  const chain = [{ txid: 'a', height: 1, timestamp: 1 }];
  assert.equal(await dm.withInstantRows(chain), chain);
  assert.equal(await dm.noteInstantArrival({ leaf_id: 'Z', asset: A1, value: '1' }), false, 'nothing recorded in developer mode');
  await openWallet('w1', 'user');
  for (const bad of ['junk', 5, null, { w1: 'junk' }, { w1: [null, 1, { dir: 'x' }] }]) {
    await store('ext.default.instantHistory', bad);
    await store('ext.default.addressPayments', bad);
    assert.deepEqual(await dm.withInstantRows(chain), chain);
  }
  await store('ext.default.instantHistory', 'junk');
  assert.equal(await dm.noteInstantSent({ asset: A1, atoms: '5' }), true, 'a corrupt record is written over');
  await resetChromeStub();
  assert.deepEqual(await dm.withInstantRows(chain), chain, 'no wallet open');
});

test('what a row says has none of the protocol\'s words, and the service worker and popup are wired', () => {
  for (const s of Object.values(ROW_WORDS)) assert.deepEqual(forbiddenIn(s), [], s);
  for (const s of Object.values(ROW_WORDS)) assert.doesNotMatch(s, /ark|leaf|offboard|mailbox/i);
  const bg = read('background.js');
  assert.match(bg, /dm\.noteInstantArrival\(msg\.data\)/);
  assert.match(bg, /dm\.withInstantRows\(withMeta\(seq\)\)/);
  assert.match(read('src/default-mode.js'), /noteInstantSent\(\{ asset: p\.asset, atoms: p\.atoms \}\)/);
  assert.match(read('popup/popup.js'), /if \(t\.instant\)/);
});
