// Extension offscreen-ark drain() stays in lockstep with vendored vendor/btc-ark.js exit-fee
// reserve planning (#450): honors { utxos, reserve }, preserves a kept reserve UTXO untouched,
// enforces change >= reserve (> BTC_DUST), and enforces feeFor(1) on 1-output drains.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { boardAmount, exitReserve, selectBoardPlan, BOARD_FEERATE, BTC_DUST_SATS } from '../vendor/btc-ark.js';
import { BTC_FEERATE } from '../src/config.js';

const offscreenSrc = readFileSync(new URL('../offscreen-ark.js', import.meta.url), 'utf8');

function extractDrain() {
  const dustMatch = offscreenSrc.match(/const BTC_DUST = (\d+n);/);
  assert.ok(dustMatch, 'BTC_DUST defined in offscreen-ark.js');
  const realDust = BigInt(dustMatch[1].slice(0, -1));
  assert.equal(realDust, BTC_DUST_SATS);
  assert.equal(BTC_FEERATE, BOARD_FEERATE);
  const start = offscreenSrc.indexOf('function drain(');
  const end = offscreenSrc.indexOf('\nasync function broadcast(', start);
  assert.ok(start > 0 && end > start);
  const fnSrc = offscreenSrc.slice(start, end);
  let lastTx = null;
  class FakeTx {
    constructor() { this.inputs = []; this.outputs = []; this.id = '22'.repeat(32); this.hex = '0200'; lastTx = this; }
    addInput(x) { this.inputs.push(x); }
    addOutputAddress(addr, amt) { this.outputs.push({ addr, amt }); }
    toPSBT() { return new Uint8Array([0x70, 0x73]); }
    sign() {}
    finalize() {}
  }
  const fakeBtc = {
    Transaction: FakeTx,
    TEST_NETWORK: {},
    p2wpkh: (_pk) => ({ address: 'tb1qchange0' }),
  };
  const drain = new Function('btc', 'keys', 'BTC_FEERATE', 'BTC_DUST', `
    ${fnSrc}
    return drain;
  `)(fakeBtc, () => (_internal, idx) => ({ publicKey: new Uint8Array([idx]) }), BTC_FEERATE, realDust);
  return { drain, last: () => lastTx };
}

const mkUtxo = (i, value) => ({
  txid: String(i).repeat(64).slice(0, 64),
  vout: i,
  value,
  script: new Uint8Array(22),
  priv: new Uint8Array(32).fill(i + 1),
  confirmed: true,
});

test('offscreen-ark drain matches boardAmount reserve change parity across input counts', async () => {
  const { drain, last } = extractDrain();
  const info = { min_board_sat: '50000', max_vtxo_sat: '10000000' };
  const reserve = exitReserve({ fee_rate: 2, coins: [], worth: null });
  assert.equal(reserve, 4_080n);

  for (const n of [1, 2, 5]) {
    const sel = Array.from({ length: n }, (_, i) => mkUtxo(i, 100_000n));
    const plan = boardAmount(sel, info, 330n, BOARD_FEERATE, null, reserve);
    const build = drain(sel, 0);
    await build('tb1pboard', plan.amount, { utxos: sel, reserve });
    assert.equal(last().inputs.length, n);
    assert.equal(last().outputs.length, 2);
    assert.equal(last().outputs[0].amt, plan.amount);
    assert.equal(last().outputs[1].amt, reserve);
  }
});

test('offscreen-ark drain honors opts.utxos to leave a kept reserve UTXO untouched and enforces reserve & 1-output fees', async () => {
  const { drain, last } = extractDrain();
  const info = { min_board_sat: '50000', max_vtxo_sat: '10000000' };
  const uRes = mkUtxo(1, 4_080n);
  const uNew = mkUtxo(2, 200_000n);
  const plan = selectBoardPlan([uRes, uNew], info, 330n, BOARD_FEERATE, null, 4_080n);
  assert.equal(plan.kept, uRes);
  assert.deepEqual(plan.utxos, [uNew]);
  assert.equal(plan.reserve, 0n);

  // Build receives all UTXOs in closure `sel`, but opts.utxos restricts spending strictly to [uNew].
  const build = drain([uRes, uNew], 0);
  await build('tb1pboard', plan.amount, { utxos: plan.utxos, reserve: plan.reserve });
  assert.equal(last().inputs.length, 1);
  assert.equal(last().inputs[0].txid, uNew.txid);
  assert.equal(last().outputs.length, 1);
  assert.equal(last().outputs[0].amt, 199_756n);

  // 1 sat above exact feeFor(1) = 244 rejects on a 1-output drain.
  await assert.rejects(build('tb1pboard', 199_757n, { utxos: [uNew], reserve: 0n }), /not enough BTC for the move and its fee/);
  // Exact reserve boundary: change = 4,079 (< 4,080, above dust) rejects; change = 4,080 succeeds.
  await assert.rejects(build('tb1pboard', 195_615n, { utxos: [uNew], reserve: 4_080n }), /exit reserve/);
  await build('tb1pboard', 195_614n, { utxos: [uNew], reserve: 4_080n });
  assert.equal(last().outputs.length, 2);
  assert.equal(last().outputs[1].amt, 4_080n);
  // Dust-dropping shortfall also rejects.
  await assert.rejects(build('tb1pboard', 199_478n, { utxos: [uNew], reserve: 4_080n }), /exit reserve/);
  // Authorization check() runs before tx construction.
  let denied = false;
  const guarded = drain([uNew], 0, () => { if (denied) throw new Error('wallet stopped'); });
  denied = true;
  await assert.rejects(guarded('tb1pboard', 195_614n, { utxos: [uNew], reserve: 4_080n }), /wallet stopped/);
});

test('offscreen-ark board() passes drain(sel, ...) directly so ark.board forwards { utxos, reserve }', () => {
  assert.match(offscreenSrc, /buildUnsigned:\s*drain\(sel,\s*Number\(changeNext\)\s*\|\|\s*0,\s*check\),/);
});
