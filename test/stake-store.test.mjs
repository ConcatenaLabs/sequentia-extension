// What earlier versions of the extension kept to finish a join later is dropped at the worker's
// start, for every staking key this browser has held, and each wallet's popup says so once, only
// to the wallet it belonged to (src/stake-store.js). Run as the worker runs it, on a store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropLegacyJoins, claimLegacyNotice, keyedStore } from '../src/stake-store.js';
import * as SR from '../vendor/stake-records.js';

function memStore(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k),
    key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; }, map: m,
  };
}
const A = '02' + 'aa'.repeat(32), B = '03' + 'bb'.repeat(32);
const scriptOf = (h) => '0014' + h.repeat(20);
// A payment whose output 0 pays `script` (enough of a transaction for parseTx).
function paymentTo(script) {
  const n = script.length / 2;
  return '02000000' + '00' + '01' + '11'.repeat(32) + '00000000' + '00' + 'ffffffff'
    + '01' + '01' + '22'.repeat(32) + '01' + '0000000005f5e100' + '00' + n.toString(16).padStart(2, '0') + script + '00000000';
}

test('every staking key\'s stored join is dropped at start, and its own popup says so once', () => {
  const base = memStore({
    [`swk.sequentia.pendingDelegation.${A}`]: JSON.stringify({ createTxid: 'c1', authHex: 'ff' }),
    [`swk.sequentia.retiredJoin.${B}`]: JSON.stringify({ txid: 't', replaces: 'c2' }),
    'ext.stakes.x': '[]',
  });
  assert.equal(dropLegacyJoins(base), 2);
  assert.ok(![...base.map.keys()].some((k) => k.startsWith('swk.sequentia.pendingDelegation') || k.startsWith('swk.sequentia.retiredJoin')),
    'nothing that can be sent is kept');
  assert.equal(base.getItem('ext.stakes.x'), '[]', 'nothing else is touched');
  // Noted in the shared module's list under each key; said once the chain shows that join's record
  // neither mined nor waiting (stakingState marks it ready), so it is held, not said, until then.
  const listOf = (pub) => JSON.parse(base.getItem(`${SR.NOTICE_KEY}.${pub}`) || '[]');
  assert.deepEqual(listOf(A), [{ kind: 'earlier', txid: null }], 'a txid that is not one is not kept');
  assert.deepEqual(listOf(B), [{ kind: 'earlier', txid: null }]);
  assert.deepEqual(SR.takeNotice({ store: keyedStore(base, A), stakerPublicKey: () => A }), [], 'not said before the chain is read');
  assert.equal(dropLegacyJoins(base), 0, 'nothing more at the next start');
});

test('the released version\'s join (one, unkeyed): dropped, its bytes not kept, said only to the wallet it paid', () => {
  const C9 = 'c9'.repeat(32);
  const base = memStore({ 'swk.sequentia.pendingDelegation': JSON.stringify({ createTxid: C9, authHex: paymentTo(scriptOf('44')), coinVout: 0, createHex: 'beef' }) });
  assert.equal(dropLegacyJoins(base), 1);
  assert.equal(base.getItem('swk.sequentia.pendingDelegation'), null);
  assert.doesNotMatch([...base.map.values()].join(), /beef|5f5e100/, 'no transaction bytes kept');
  const listOf = (pub) => JSON.parse(base.getItem(`${SR.NOTICE_KEY}.${pub}`) || '[]');
  const other = { store: keyedStore(base, B), stakerScript: () => scriptOf('55'), stakerPublicKey: () => B };
  claimLegacyNotice(other, base);
  assert.deepEqual(listOf(B), [], 'not noted for another wallet');
  const mine = { store: keyedStore(base, A), stakerScript: () => scriptOf('44'), stakerPublicKey: () => A };
  claimLegacyNotice(mine, base);
  assert.deepEqual(listOf(A), [{ kind: 'earlier', txid: C9 }]);
  claimLegacyNotice(mine, base);
  assert.deepEqual(listOf(A), [{ kind: 'earlier', txid: C9 }], 'noted once');
});

test('the notes are the shared module\'s, under each staking key, and go with a removed wallet', () => {
  const base = memStore();
  // What the shared module writes passes through the keyed store as it is.
  keyedStore(base, A).setItem(`${SR.LAST_RECORD_KEY}.${A}`, '1');
  keyedStore(base, A).setItem(`${SR.NOTICE_KEY}.${A}`, '[]');
  keyedStore(base, B).setItem(`${SR.LAST_RECORD_KEY}.${B}`, '2');
  assert.deepEqual([...base.map.keys()].sort(), [`${SR.LAST_RECORD_KEY}.${A}`, `${SR.NOTICE_KEY}.${A}`, `${SR.LAST_RECORD_KEY}.${B}`].sort());
  SR.forgetStakeNotes(base, A);
  assert.deepEqual([...base.map.keys()], [`${SR.LAST_RECORD_KEY}.${B}`], 'only the removed wallet\'s');
});

// A note as this branch wrote it before the earlier notes were kept (the newest note alone, with
// `tried`, `sent` and `spends`), and the released version's stored join: both read without loss
// once the shared module keeps earlier notes under their own key.
test('a note written before the earlier notes were kept reads as it was, and the earlier notes go with a removed wallet', () => {
  const base = memStore();
  const T = 'ab'.repeat(32), C = 'cd'.repeat(32);
  const note = { txid: T, expiry: 200, at: 56, kind: 'join', signer: B, tried: true, sent: false, spends: { txid: C, vout: 1 } };
  base.setItem(`${SR.LAST_RECORD_KEY}.${A}`, JSON.stringify(note));
  base.setItem(`${SR.NOTICE_KEY}.${A}`, JSON.stringify([{ kind: 'failed', txid: 'ef'.repeat(32) }]));
  const ctx = { store: keyedStore(base, A), stakerPublicKey: () => A };
  assert.deepEqual(SR.keptNoteTxids(ctx), [T], 'the note is read, and its record kept for the replay');
  assert.deepEqual(JSON.parse(base.getItem(`${SR.LAST_RECORD_KEY}.${A}`)), note, 'reading changes nothing');
  // The earlier notes' key passes through the keyed store as the module writes it, and goes with the wallet.
  keyedStore(base, A).setItem(`${SR.EARLIER_RECORDS_KEY}.${A}`, '[]');
  assert.ok(base.map.has(`${SR.EARLIER_RECORDS_KEY}.${A}`));
  SR.forgetStakeNotes(base, A);
  assert.deepEqual([...base.map.keys()], [], 'the newest note, the earlier ones and the notices all go');
});

test('the worker\'s storage keeps every key the module writes across a restart', async () => {
  const saved = {};
  globalThis.chrome = { storage: { local: { set: async (o) => Object.assign(saved, JSON.parse(JSON.stringify(o))), get: async (k) => ({ [k]: saved[k] }) } } };
  const had = globalThis.localStorage; delete globalThis.localStorage;
  try {
    const shim = await import('../src/shim.js?first');
    globalThis.localStorage.setItem(`${SR.LAST_RECORD_KEY}.${A}`, '{"txid":"x"}');
    globalThis.localStorage.setItem(`${SR.EARLIER_RECORDS_KEY}.${A}`, '[{"txid":"y"}]');
    await new Promise((r) => setTimeout(r, 0));
    // A new worker: a fresh shim, hydrated from what was written.
    delete globalThis.localStorage;
    const again = await import('../src/shim.js?second');
    await again.hydrateShim();
    assert.equal(globalThis.localStorage.getItem(`${SR.EARLIER_RECORDS_KEY}.${A}`), '[{"txid":"y"}]');
    assert.equal(globalThis.localStorage.getItem(`${SR.LAST_RECORD_KEY}.${A}`), '{"txid":"x"}');
    assert.ok(shim);
  } finally { globalThis.localStorage = had; delete globalThis.chrome; }
});
