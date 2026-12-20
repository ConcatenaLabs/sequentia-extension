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
