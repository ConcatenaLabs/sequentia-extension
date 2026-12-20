import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paidRoomBuyer } from '../src/paid-room.js';
const p = { node_key: 'n', asset: 'a', amount: 100 };
function setup(q = { ok: true, due_now: 3, pay_to: 'address' }, refusal = false) {
  const calls = []; let rec;
  const buy = paidRoomBuyer({ quote: async () => { calls.push('quote'); return q; },
    pay: async (v) => { calls.push(v); return { txid: 'tx' }; },
    claim: async (v) => { calls.push(v); if (refusal) throw Error('no stock'); return { ok: true }; },
    load: async () => rec, save: async (_, v) => { rec = v; } });
  return { buy, calls };
}
test('quote, pay due including debt, claim prepaid', async () => {
  const { buy, calls } = setup(); await buy(p);
  assert.equal(calls[0], 'quote'); assert.equal(calls[1].amount, '3');
  assert.equal(calls[2].mode, 'prepaid'); assert.equal(calls[2].fee_txid, 'tx');
});
test('zero fee does not pay', async () => {
  const { buy, calls } = setup({ ok: true, due_now: 0 }); await buy(p); assert.equal(calls.length, 2);
});
test('quote refusal stops before payment', async () => {
  const { buy, calls } = setup({ ok: false, reason: 'already owed' });
  await assert.rejects(buy(p), /already owed/); assert.deepEqual(calls, ['quote']);
});
test('paid refusal retries the same receipt', async () => {
  const { buy, calls } = setup(undefined, true);
  await assert.rejects(buy(p), /already paid.*no stock/);
  await assert.rejects(buy(p), /already paid/);
  assert.equal(calls.filter(c => c.address).length, 1);
});
test('service waiting receipt avoids another payment', async () => {
  const { buy, calls } = setup({ ok: true, due_now: 3, paid_waiting: { amount: 100, fee_txid: 'old' } });
  await buy(p); assert.equal(calls.length, 2); assert.equal(calls[1].fee_txid, 'old');
});
test('insufficient funds prevents claim', async () => {
  const buy = paidRoomBuyer({ quote: async () => ({ ok: true, due_now: 3, pay_to: 'a' }), load: async () => null,
    pay: async () => { throw Error('Not enough on-chain funds'); }, claim: () => assert.fail('must not claim'), save: () => assert.fail('must not save') });
  await assert.rejects(buy(p), /Not enough on-chain funds/);
});

test('minimum is requoted and claimed', async () => {
  const amounts = [];
  const buy = paidRoomBuyer({ load: async () => null, save: async () => {},
    quote: async v => { amounts.push(v.amount); return v.amount < 200 ? { ok: false, min: 200 } : { ok: true }; },
    pay: () => assert.fail(), claim: async v => { assert.equal(v.amount, 200); return { ok: true }; } });
  await buy(p); assert.deepEqual(amounts, [100, 200]);
});

test('stale, undersized and different-asset receipts do not block purchases', async () => {
  for (const [rec, q] of [
    [{ ...p, fee_txid: 'old' }, { ok: false, already_have_room: true }],
    [{ ...p, amount: 50, fee_txid: 'old' }, { ok: true }],
    [{ ...p, asset: 'other', fee_txid: 'old' }, { ok: true }],
    [{ ...p, fee_txid: 'old' }, { ok: true, paid_waiting: null }],
  ]) {
    const saved = [];
    const buy = paidRoomBuyer({ load: async () => rec, save: async (_, v) => saved.push(v),
      quote: async () => q, pay: () => assert.fail(), claim: async v => { assert.equal(v.fee_txid, undefined); return { ok: true }; } });
    if (q.already_have_room) await assert.rejects(buy(p), /channel already/); else await buy(p);
    assert.equal(saved[0], null);
  }
});

test('generation changes abort before paying; expectedGen reaches payment', async () => {
  for (const changed of [true, false]) {
    let gen = 7, paid = false;
    const buy = paidRoomBuyer({ capture: () => gen, guard: g => { if (g !== gen) throw Error('wallet changed'); },
      load: async () => null, save: async () => {},
      quote: async () => { if (changed) gen++; return { ok: true, due_now: 1, pay_to: 'a' }; },
      pay: async v => { paid = true; assert.equal(v.expectedGen, 7); return { txid: 'tx' }; }, claim: async () => ({ ok: true }) });
    if (changed) await assert.rejects(buy(p), /wallet changed/); else await buy(p);
    assert.equal(paid, !changed);
  }
});

test('successful claim survives cleanup failure', async () => {
  const result = { ok: true, channel_id: 'channel' };
  const buy = paidRoomBuyer({ load: async () => null, quote: async () => ({ ok: true }),
    pay: () => assert.fail(), claim: async () => result, save: async () => { throw Error('storage'); } });
  assert.equal(await buy(p), result);
});

import { inboundServiceResult, clearPaidRoomReceipts } from '../src/paid-room.js';
import { readFile } from 'node:fs/promises';
test('requestInbound exposes service fields directly', async () => {
  const result = { ok: true, channel_id: 'channel' };
  assert.equal(inboundServiceResult({ requested: true, result }), result);
  assert.equal(inboundServiceResult({ requested: false, existing: 100 }).already_had_inbound, true);
  const src = await readFile(new URL('../src/ln.js', import.meta.url), 'utf8');
  assert.match(src, /return inboundServiceResult\(r\)/);
  assert.match(src, /capture: \(\) => engine.getWalletGen\(\)/);
});
test('wallet removal clears persisted room receipts only', async () => {
  let removed;
  await clearPaidRoomReceipts({ get: async () => ({ 'ext.paidRoom.n': {}, unrelated: 1 }), remove: async keys => { removed = keys; } });
  assert.deepEqual(removed, ['ext.paidRoom.n']);
  const src = await readFile(new URL('../background.js', import.meta.url), 'utf8');
  assert.match(src, /await vaultDestroy\(password\);\s+await lnCache.wipe\(lnIo.del, arkTag\);\s+await clearPaidRoomReceipts\(chrome.storage.local\)/);
});
