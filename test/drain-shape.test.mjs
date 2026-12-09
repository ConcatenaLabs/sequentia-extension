// A drain of tSEQ that spends a confidential coin whose blinding does not cancel, every other output
// in the clear, carries ONE output the kit adds: a bare OP_RETURN (script 6a) whose value is
// confidential and commits to zero, with its range and surjection proofs and no nonce. The payment
// and the fee are all that was spent; the carrier is never a payment, a burn or a recipient, and is
// never shown. Checked on a transaction of that shape built here byte by byte (the kit package this
// branch holds does not make one), read by the shared module's parser as the wallet reads one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drainPays, isCarrier, CARRIER_SCRIPT } from '../src/drain-shape.js';
import { parseTx } from '../vendor/stake-records.js';
import { readFileSync } from 'node:fs';

const POLICY = 'b2e15d0d7a0c94e4e2ce0fe6e8691b9e451377f6e46e8045a86f7c4b5d4f0f23';
const SPK = '0014' + '5c'.repeat(20);
const rev = (h) => h.match(/../g).reverse().join('');
const be8 = (n) => BigInt(n).toString(16).padStart(16, '0');
const varint = (n) => n.toString(16).padStart(2, '0');
const explicit = (atoms, script) => '01' + rev(POLICY) + '01' + be8(atoms) + '00' + varint(script.length / 2) + script;
// The carrier: a confidential asset (0a + 32 bytes), a confidential value committing to zero
// (08 + 32 bytes), no nonce, script exactly 6a.
const carrier = () => '0a' + '11'.repeat(32) + '08' + '22'.repeat(32) + '00' + '01' + CARRIER_SCRIPT;
const fee = (atoms) => explicit(atoms, '');
function tx(outputs, proofs) {
  const input = '33'.repeat(32) + '00000000' + '00' + 'ffffffff';
  const inWitness = '00' + '00' + '01' + '02' + 'aaaa' + '00';   // no issuance proofs; one script witness item; no pegin witness
  const outWitness = proofs.map(([sur, rng]) => varint(sur / 1) + 'cc'.repeat(sur) + varint(rng) + 'dd'.repeat(rng)).join('');
  return '02000000' + '01' + '01' + input + varint(outputs.length) + outputs.join('') + '00000000' + inWitness + outWitness;
}
const PAY = 99_999_997_012n, FEE = 518n;
const clear = tx([explicit(PAY, SPK), fee(FEE)], [[0, 0], [0, 0]]);
const carried = tx([explicit(PAY, SPK), carrier(), fee(FEE)], [[0, 0], [67, 65], [0, 0]]);

test('the transaction built here is the carrier\'s shape, as the wallet reads it', () => {
  const outs = parseTx(carried).outputs;
  assert.equal(outs.length, 3);
  assert.deepEqual(outs[1], { script: '6a', value: null, asset: null }, 'script exactly 6a, its value and asset confidential');
  assert.ok(isCarrier(outs[1]));
  assert.equal(isCarrier(outs[0]), false);
  assert.equal(isCarrier({ script: '6a', value: 0n, asset: POLICY }), false, 'an OP_RETURN with a value in the clear is not the carrier');
});

test('a drain pays the payment alone: with or without the carrier, never counting it', () => {
  assert.equal(drainPays(parseTx(clear).outputs, SPK, POLICY), PAY);
  assert.equal(drainPays(parseTx(carried).outputs, SPK, POLICY), PAY, 'the carrier is not a payment');
});

test('anything else beside the payment and the fee is refused: two carriers, a recipient, a burn in the clear', () => {
  const two = tx([explicit(PAY, SPK), carrier(), carrier(), fee(FEE)], [[0, 0], [67, 65], [67, 65], [0, 0]]);
  assert.throws(() => drainPays(parseTx(two).outputs, SPK, POLICY), /something other than the address/);
  const other = tx([explicit(PAY - 1000n, SPK), explicit(1000n, '0014' + '77'.repeat(20)), fee(FEE)], [[0, 0], [0, 0], [0, 0]]);
  assert.throws(() => drainPays(parseTx(other).outputs, SPK, POLICY), /something other than the address/);
  const burn = tx([explicit(PAY - 1000n, SPK), explicit(1000n, '6a'), fee(FEE)], [[0, 0], [0, 0], [0, 0]]);
  assert.throws(() => drainPays(parseTx(burn).outputs, SPK, POLICY), /something other than the address/);
  assert.throws(() => drainPays(parseTx(tx([carrier(), fee(FEE)], [[67, 65], [0, 0]])).outputs, SPK, POLICY), /nothing left to send/);
});

test('the engine reads a drain through this check, and shows the person what it pays', () => {
  const engine = readFileSync(new URL('../src/engine.js', import.meta.url), 'utf8');
  const fn = engine.slice(engine.indexOf('function drainedAtoms('), engine.indexOf('\n}\n', engine.indexOf('function drainedAtoms(')));
  assert.match(fn, /return drainPays\(outs, spk, POLICY_HEX\);/);
  // The review's figure of a drained row is that payment (prepareSeqSend), and History lists the
  // wallet's own changes in balance (seqHistory), where a carrier, which pays no one, never appears.
  assert.match(engine, /if \(drainTo\) review\[0\]\.atoms = drainedAtoms\(pset, drainTo\)\.toString\(\);/);
  const hist = engine.slice(engine.indexOf('export function seqHistory('), engine.indexOf('\n}\n', engine.indexOf('export function seqHistory(')));
  assert.doesNotMatch(hist, /outputs\(\)/, 'History lists balance changes, not outputs');
});
