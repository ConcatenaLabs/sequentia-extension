// The approval's words for the kit's signing scope (src/psetscope.js). The facts and the refusals
// are the kit's (Wollet.signingScope, tested in the kit and on a private chain by
// test/regtest/signpset-scope.mjs); here, that the rows say what the scope says, with absolute
// amounts, the fee once, and none of default mode's developer words.
import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalLines, scopeWords, allowList, refusalWords, kitRefusal, SCOPE_WORDS } from '../src/psetscope.js';
import { forbiddenIn } from '../vendor/user-trade.js';

const G = 'a'.repeat(64), U = 'b'.repeat(64);
const T = { [G]: 'GOLD', [U]: 'USDX' };
const amount = (atoms, h) => (Number(atoms) / 1e8).toString() + ' ' + T[h];
const address = (s) => 'addr:' + s.slice(0, 6);
const out = (index, o) => ({ index, script: '0014' + String(index).repeat(4), mine: false, hiddenToWallet: false, fee: false, asset: G, value: '0', ...o });
const scope = (o) => ({ txid: 't', lockTime: 0, digest: 'd', signed: [], outputs: [], covered: [], balance: {}, fee: null, feeCovered: false, otherIssuances: [], ...o });
const rows = (s) => approvalLines(s, { amount, address });

test('all: everything that leaves the wallet, without a minus; the fee stated, never who paid it', () => {
  const s = scope({
    signed: [{ index: 0, outpoint: 'x:0', asset: G, value: '1000000000', sighash: 1, sighashName: 'all', output: null, thisInputOnly: false }],
    outputs: [out(0, { value: '300000000' }), out(1, { mine: true, value: '699900000' }), out(2, { fee: true, script: '', value: '100000' })],
    covered: [0, 1, 2], balance: { [G]: '-300100000' }, fee: { asset: G, value: '100000' }, feeCovered: true,
  });
  assert.deepEqual(rows(s), [['You send', '3.001 GOLD'], ['Network fee', '0.001 GOLD for the whole transaction; what your coins pay of it is in You send']]);
});

test('a resting order: the coin, the one payment, how long it stays valid and how to cancel it', () => {
  const s = scope({
    signed: [{ index: 0, outpoint: 'x:0', asset: G, value: '1000000000', sighash: 0x83, sighashName: 'single|anyonecanpay', output: 0, thisInputOnly: true }],
    outputs: [out(0, { mine: true, asset: U, value: '500000000' })],
    covered: [0], balance: { [G]: '-1000000000', [U]: '500000000' }, fee: null, feeCovered: false,
  });
  assert.deepEqual(rows(s), [
    ['Your signature', scopeWords(s.signed[0])],
    ['Your coin it spends', '10 GOLD'],
    ['The one payment it covers', '5 USDX to this wallet'],
    ['Note', SCOPE_WORDS.staysValid],
    ['Note', SCOPE_WORDS.counts],
    ['You send', '10 GOLD'],
    ['You receive', '5 USDX'],
    ['Network fee', SCOPE_WORDS.feeFree],
  ]);
  assert.match(scopeWords(s.signed[0]), /^covers only this coin and this one payment/);
});

test('single and all|anyonecanpay say what stays free', () => {
  assert.match(scopeWords({ output: 1, thisInputOnly: false }), /every coin in the transaction but only this one payment/);
  assert.match(scopeWords({ output: null, thisInputOnly: true }), /every payment but only this coin/);
});

test('a fee in another asset, a hidden payment to the wallet, another coin issuing, a lock time', () => {
  const s = scope({
    signed: [{ index: 0, outpoint: 'x:0', asset: G, value: '100', sighash: 1, sighashName: 'all', output: null, thisInputOnly: false }],
    outputs: [out(0, { mine: false, hiddenToWallet: true, asset: null, value: null }), out(1, { fee: true, script: '', asset: U, value: '7' })],
    covered: [0, 1], balance: { [G]: '-100' }, fee: { asset: U, value: '7' }, feeCovered: true, otherIssuances: [1], lockTime: 800000,
  });
  assert.deepEqual(rows(s), [
    ['You send', '0.000001 GOLD'],
    ['Network fee', SCOPE_WORDS.feeOf('7e-8 USDX')],
    ['Note', 'A hidden payment to this wallet is included and is not counted, because the wallet cannot be sure it will be able to read it.'],
    ['Note', SCOPE_WORDS.otherIssues],
    ['Note', 'It cannot be confirmed before block 800000.'],
  ]);
});

test('a fee the signatures cover but whose amount the wallet cannot see', () => {
  const s = scope({ signed: [{ index: 0, asset: G, value: '1', sighash: 1, output: null, thisInputOnly: false }], outputs: [out(0, {})], covered: [0], balance: { [G]: '-1' }, fee: null, feeCovered: true });
  assert.deepEqual(rows(s).at(-1), ['Network fee', SCOPE_WORDS.feeUnknown]);
});

test('allowSighash as the kit takes it', () => {
  assert.deepEqual(allowList(null), []);
  assert.deepEqual(allowList('single|anyonecanpay'), ['single|anyonecanpay']);
  assert.deepEqual(allowList(['single', 'all|anyonecanpay']), ['single', 'all|anyonecanpay']);
});

test('the approval\'s words carry none of default mode\'s developer words', () => {
  const texts = Object.values(SCOPE_WORDS).map((w) => (typeof w === 'function' ? w('X') : w));
  for (const s of [{ output: 0, thisInputOnly: true }, { output: 0 }, { output: null, thisInputOnly: true }]) texts.push(scopeWords(s));
  for (const t of texts) assert.deepEqual(forbiddenIn(t), [], t);
});

test('the kit\'s refusal codes in the wallets\' words', () => {
  assert.equal(refusalWords({ code: 'witness-utxo-mismatch', input: 0 }), "input 0 describes this wallet's coin differently from the coin the wallet holds; it signs nothing");
  assert.equal(refusalWords({ code: 'sighash-not-allowed', input: 1, sighash: 0x83, sighashName: 'single|anyonecanpay' }), 'input 1 asks for a signature with hash type single|anyonecanpay, which the site did not declare (allowSighash: "single|anyonecanpay")');
  assert.equal(refusalWords({ code: 'sighash-name-covers-no-output', name: 'none' }), 'allowSighash: "none" covers no output, and this wallet never signs it');
  assert.equal(refusalWords({ code: 'something-new', message: 'the kit\'s sentence' }), 'the kit\'s sentence');
  assert.deepEqual(kitRefusal(new Error(JSON.stringify({ refusal: { code: 'digest-mismatch' } }))), { code: 'digest-mismatch' });
  assert.equal(kitRefusal(new Error('No signature added')), null);
});
