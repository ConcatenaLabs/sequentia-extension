// What each of the wallet's signatures on a site's PSET covers (src/psetscope.js): every hash
// type the kit and Elements define, signed as described or refused with its reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import { scopePlan, readAllow, planKey, scopeWords, sighashName, SCOPE_WORDS, UNREADABLE, NOTHING_OF_YOURS } from '../src/psetscope.js';
import { forbiddenIn } from '../vendor/user-trade.js';

const G = 'a'.repeat(64), U = 'b'.repeat(64);
// A resting order's shape: the wallet's coin at input 0, what it asks for at output 0, its
// change at output 1, someone else's coin at input 1, the fee at output 2.
const inputs = () => [
  { mine: true, asset: G, atoms: 1000n, blinded: false },
  { mine: false, asset: U, atoms: 5000n, blinded: false },
];
const outputs = () => [
  { mine: true, asset: U, atoms: 4000n, fee: false, script: '0014aa' },
  { mine: true, asset: G, atoms: 990n, fee: false, script: '0014bb' },
  { mine: false, asset: G, atoms: 10n, fee: true, script: '' },
];
const plan = (sighash, allow, ins = inputs(), outs = outputs()) => scopePlan({ inputs: ins, outputs: outs, sighash, allow: readAllow(allow) });
const refused = (sighash, allow, re, ins, outs) => assert.throws(() => plan(sighash, allow, ins, outs), (e) => { assert.match(e.message, re); return true; });

test('all, absent or explicit: everything covered, signed as asked', () => {
  const p = plan([0x01, 0x83], null);
  assert.deepEqual(p.covered, [0, 1, 2]);
  assert.equal(p.narrow, false);
  assert.deepEqual(p.deltas, { [U]: 4000n, [G]: -10n });
  assert.deepEqual(p.fee, { asset: G, atoms: 10n });
  assert.equal(p.scope.length, 0);
  // Only the wallet's own inputs count: input 1's 0x83 is someone else's signature.
  assert.deepEqual(p.signed.map((s) => [s.index, s.name]), [[0, 'all']]);
});

test('single|anyonecanpay declared: only the input and the output at its index count', () => {
  const p = plan([0x83, 0x01], 'single|anyonecanpay');
  assert.deepEqual(p.covered, [0]);
  assert.deepEqual(p.deltas, { [G]: -1000n, [U]: 4000n }, 'the change at output 1 is not counted: the signature does not cover it');
  assert.equal(p.fee, null); assert.equal(p.feeCovered, false);
  assert.equal(p.scope.length, 1);
  assert.equal(p.scope[0].output.index, 0);
  assert.match(scopeWords(p.scope[0]), /covers only this coin and this one payment\. Everything else in the transaction can still change/);
});

test('single declared: every input, one output', () => {
  const p = plan([0x03, 0x01], ['single']);
  assert.deepEqual(p.covered, [0]);
  assert.match(scopeWords(p.scope[0]), /covers every coin in the transaction but only this one payment\. The other payments can still change/);
});

test('all|anyonecanpay declared: every output, this input', () => {
  const p = plan([0x81, 0x01], 'ALL|AnyoneCanPay');
  assert.deepEqual(p.covered, [0, 1, 2]);
  assert.deepEqual(p.deltas, { [U]: 4000n, [G]: -10n });
  assert.match(scopeWords(p.scope[0]), /covers every payment but only this coin\. Other coins can be added to the transaction or taken out/);
});

test('anything but all, undeclared: refused, naming the declaration it needs', () => {
  refused([0x83, 1], null, /input 0 asks for a signature with hash type single\|anyonecanpay, which the site did not declare \(allowSighash: "single\|anyonecanpay"\)/);
  refused([0x03, 1], 'single|anyonecanpay', /hash type single, which the site did not declare/);
  refused([0x81, 1], null, /all\|anyonecanpay, which the site did not declare/);
});

test('none, in any combination, declared or not: refused', () => {
  for (const t of [0x02, 0x82, 0x42, 0xc2]) refused([t, 1], null, /cover none of the outputs.*never signs that/);
  assert.throws(() => readAllow('none'), /covers no output, and this wallet never signs it/);
  assert.throws(() => readAllow(['single', 'none|anyonecanpay']), /never signs it/);
});

test('single on an input with no output at its index: refused, declared or not', () => {
  const ins = [{ mine: false, asset: U, atoms: 1n }, { mine: false, asset: U, atoms: 1n }, { mine: true, asset: G, atoms: 5n }];
  const outs = [{ mine: false, asset: G, atoms: 4n, fee: false, script: '00' }, { mine: false, asset: G, atoms: 1n, fee: true, script: '' }];
  refused([1, 1, 0x83], 'single|anyonecanpay', /the transaction has no output 2: the signature would cover no output/, ins, outs);
  refused([1, 1, 0x03], 'single', /no output 2/, ins, outs);
});

test('the rangeproof flag, default on a segwit v0 key, and every other value: refused', () => {
  for (const t of [0x41, 0x43, 0xc1, 0xc3]) refused([t, 1], 'single|anyonecanpay', /\(the rangeproof flag\), which this wallet does not sign with/);
  for (const t of [0x00, 0x04, 0x80, 0xff, 0x101, 0x01000001]) refused([t, 1], null, /which this wallet does not sign with/);
});

test('several signatures: only what every one covers is counted', () => {
  const ins = [{ mine: true, asset: G, atoms: 100n }, { mine: true, asset: G, atoms: 200n }];
  const outs = [{ mine: true, asset: U, atoms: 1n, fee: false, script: '' + '00' }, { mine: true, asset: U, atoms: 2n, fee: false, script: '01' }, { mine: false, asset: G, atoms: 3n, fee: true, script: '' }];
  let p = plan([0x83, 0x83], 'single|anyonecanpay', ins, outs);
  assert.deepEqual(p.covered, []);
  assert.deepEqual(p.deltas, { [G]: -300n }, 'no output is covered by both signatures');
  p = plan([0x83, 0x01], 'single|anyonecanpay', ins, outs);
  assert.deepEqual(p.covered, [0]);
  assert.deepEqual(p.deltas, { [G]: -300n, [U]: 1n });
});

test('a coin or a covered output the wallet cannot read: the plan says so; a narrow one is the caller\'s refusal', () => {
  const ins = [{ mine: true, asset: null, atoms: null, blinded: true }];
  const p = plan([1, 1], null, [...ins, inputs()[1]], outputs());
  assert.equal(p.readable, false); assert.equal(p.narrow, false);
  const outs = outputs(); outs[0] = { mine: false, asset: null, atoms: null, fee: false, script: '00' };
  const q = plan([0x83], 'single|anyonecanpay', inputs().slice(0, 1), outs);
  assert.equal(q.readable, false); assert.equal(q.narrow, true);
  // An uncovered output the wallet cannot read does not matter.
  const r = plan([0x83], 'single|anyonecanpay', inputs().slice(0, 1), [outputs()[0], { mine: false, asset: null, atoms: null, fee: false, script: '00' }]);
  assert.equal(r.readable, true);
});

test('the fee: an amount of its asset when covered; no figure when its asset is unknown', () => {
  const outs = outputs(); outs[2] = { ...outs[2], asset: null };
  const p = plan([1, 1], null, inputs(), outs);
  assert.equal(p.fee, null); assert.equal(p.feeCovered, true); assert.equal(p.feeAssetKnown, false);
  assert.equal(p.readable, false, 'a covered output whose asset is unknown is not read in the clear');
});

test('nothing of the wallet\'s, or no reading at all: refused', () => {
  assert.throws(() => plan([1, 1], null, inputs().map((i) => ({ ...i, mine: false }))), new RegExp(NOTHING_OF_YOURS));
  assert.throws(() => scopePlan({ inputs: inputs(), outputs: outputs(), sighash: [1] }), new RegExp(UNREADABLE));
});

test('a declaration must be a name the kit uses', () => {
  assert.throws(() => readAllow('SIGHASH_SINGLE'), /is not a hash type name/);
  assert.deepEqual([...readAllow(['single', 'single|anyonecanpay'])], [0x03, 0x83]);
});

test('the plan key changes with any part of what is shown', () => {
  const a = plan([0x83, 1], 'single|anyonecanpay');
  const outs = outputs(); outs[0] = { ...outs[0], atoms: 3999n };
  assert.notEqual(planKey(a), planKey(plan([0x83, 1], 'single|anyonecanpay', inputs(), outs)));
  assert.notEqual(planKey(a), planKey(plan([0x03, 1], 'single')));
  assert.equal(sighashName(0x83), 'single|anyonecanpay'); assert.equal(sighashName(0x41), '0x41');
});

test('the approval\'s words carry none of default mode\'s developer words', () => {
  const texts = Object.values(SCOPE_WORDS).map((w) => (typeof w === 'function' ? w('ADDRESS') : w));
  for (const s of [{ otherOutputsFree: true, otherInputsFree: true }, { otherOutputsFree: true }, { otherInputsFree: true }]) texts.push(scopeWords(s));
  for (const t of texts) assert.deepEqual(forbiddenIn(t), [], t);
});
