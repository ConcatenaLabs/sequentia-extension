// The approval's words for the kit's signing scope (src/psetscope.js). The facts and the refusals
// are the kit's (Wollet.signingScope, tested in the kit and on a private chain by
// test/regtest/signpset-scope.mjs); here, that the rows say what the scope says and only that:
// absolute amounts, a fee row per asset, notes only on what the signatures cover, and none of
// default mode's developer words.
import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalLines, scopeWords, allowList, refusalWords, kitRefusal, SCOPE_WORDS } from '../src/psetscope.js';
import { forbiddenIn } from '../vendor/user-trade.js';

const G = 'a'.repeat(64), U = 'b'.repeat(64), Z = 'c'.repeat(64);
// Q's real name, given by its owner or the registry, is the start of its id and an ellipsis.
const Q = 'abcdef12'.padEnd(64, '0');
const T = { [G]: 'GOLD', [U]: 'USDX', [Q]: 'abcdef12…' };
// As the wallets answer (src/assets.js assetMeta and the router, the web wallet's alike): the
// asset's name from the wallet's record, or no name when it has none; an asset with no record is
// formatted by the start of its id, in its smallest units.
const ticker = (h) => T[h] || null;
const amount = (atoms, h) => (T[h] ? (Number(atoms) / 1e8).toString() : String(atoms)) + ' ' + (T[h] || h.slice(0, 8) + '…');
const address = (s) => 'addr:' + s.slice(0, 6);
const out = (index, o) => ({ index, script: '0014' + String(index).repeat(4), mine: false, hiddenToWallet: false, fee: false, asset: G, value: '0', ...o });
const coin = (o) => ({ index: 0, outpoint: 'x:0', asset: G, value: '1000000000', sighash: 1, sighashName: 'all', output: null, thisInputOnly: false, sequence: 0xffffffff, relativeLock: null, ...o });
const scope = (o) => ({ signedTxid: 't', lockTime: 0, lockTimeBinds: false, digest: 'd', signed: [], outputs: [], covered: [], balance: {}, coversAllOutputs: true, fees: [], coversAllInputs: true, issuances: [], ...o });
const rows = (s) => approvalLines(s, { amount, address, ticker });
const FEE = (a) => SCOPE_WORDS.feeOf(a);

test('all: everything that leaves the wallet, without a minus; the fee stated, never who paid it', () => {
  const s = scope({
    signed: [coin()],
    outputs: [out(0, { value: '300000000' }), out(1, { mine: true, value: '699900000' }), out(2, { fee: true, script: '', value: '100000' })],
    covered: [0, 1, 2], balance: { [G]: '-300100000' }, fees: [{ asset: G, value: '100000' }],
  });
  assert.deepEqual(rows(s), [['You send', '3.001 GOLD'], ['Network fee', '0.001 GOLD for the whole transaction; what your coins pay of it is in You send']]);
});

test('every fee the kit totals is shown, one row per asset', () => {
  // The kit totals 0.001 and 0.002 GOLD to 0.003; a second asset has its own row.
  const s = scope({ signed: [coin()], covered: [0, 1, 2], balance: { [G]: '-300300000' }, fees: [{ asset: G, value: '300000' }, { asset: U, value: '7' }] });
  assert.deepEqual(rows(s).filter(([k]) => k === 'Network fee'), [['Network fee', FEE('0.003 GOLD')], ['Network fee', FEE('7e-8 USDX')]]);
});

test('a resting order: the coin, the one payment, how long it stays valid and how to cancel it', () => {
  const s = scope({
    signed: [coin({ sighash: 0x83, sighashName: 'single|anyonecanpay', output: 0, thisInputOnly: true })],
    outputs: [out(0, { mine: true, asset: U, value: '500000000' })],
    covered: [0], balance: { [G]: '-1000000000', [U]: '500000000' }, coversAllOutputs: false, coversAllInputs: false,
  });
  assert.deepEqual(rows(s), [
    ['Your signature', scopeWords(s.signed[0])],
    ['Your coin it spends', '10 GOLD'],
    ['The one payment it covers', '5 USDX to this wallet'],
    ['Note', 'It stays valid until this coin is spent: to cancel the order, send all your GOLD to yourself, which spends this coin too.'],
    ['Note', SCOPE_WORDS.counts],
    ['You send', '10 GOLD'],
    ['You receive', '5 USDX'],
    ['Network fee', SCOPE_WORDS.feeFree],
  ]);
  assert.match(scopeWords(s.signed[0]), /^covers only this coin and this one payment/);
});

test('a fee output the one covered payment is: that fee, and never "for the whole transaction"', () => {
  const s = scope({ signed: [coin({ sighash: 0x03, output: 0 })], outputs: [out(0, { fee: true, script: '', value: '100000' })], covered: [0], coversAllOutputs: false, fees: [{ asset: G, value: '100000' }], balance: { [G]: '-1000000000' } });
  assert.deepEqual(rows(s).filter(([k]) => k === 'Network fee'), [['Network fee', SCOPE_WORDS.feeInPayment('0.001 GOLD')]]);
  assert.ok(!rows(s).some(([, v]) => /whole transaction/.test(v)));
});

test('single and all|anyonecanpay say what stays free', () => {
  assert.match(scopeWords({ output: 1, thisInputOnly: false }), /every coin in the transaction but only this one payment/);
  assert.match(scopeWords({ output: null, thisInputOnly: true }), /every payment but only this coin/);
});

test('a hidden payment is noted only when the signatures cover it', () => {
  const hidden = { mine: false, hiddenToWallet: true, asset: null, value: null };
  const covered = scope({ signed: [coin()], outputs: [out(0, hidden)], covered: [0], balance: { [G]: '-1' } });
  assert.deepEqual(rows(covered).at(-1), ['Note', SCOPE_WORDS.hidden]);
  const free = scope({ signed: [coin({ sighash: 0x83, output: 1, thisInputOnly: true })], outputs: [out(0, hidden), out(1, {})], covered: [1], coversAllOutputs: false, coversAllInputs: false, balance: { [G]: '-1' } });
  assert.ok(!rows(free).some(([, v]) => v === SCOPE_WORDS.hidden));
});

test('an issuance the kit reports (only under a signature that covers it) shows its asset and amount', () => {
  const s = scope({ signed: [coin()], balance: { [G]: '-1' }, issuances: [{ index: 1, asset: G, amount: '5000000000', token: U, tokenAmount: '0', reissuance: true }] });
  assert.deepEqual(rows(s).at(-1), ['Note', 'Another coin in this transaction creates 50 GOLD; none of yours are used for it.']);
  // An asset this wallet has no name for: its smallest units, said so.
  const z = scope({ signed: [coin()], balance: { [G]: '-1' }, issuances: [{ index: 1, asset: Z, amount: '5000000000', token: U, tokenAmount: '0', reissuance: false }] });
  assert.deepEqual(rows(z).at(-1), ['Note', 'Another coin in this transaction creates 5000000000 of the smallest units of an asset this wallet has no name for (cccccccc…); none of yours are used for it.']);
  assert.ok(!rows(scope({ signed: [coin()], balance: { [G]: '-1' } })).some(([, v]) => /creates/.test(v)));
});

test('an asset with no name, which the wallets show by the start of its id, reads as such in every row', () => {
  const NONAME = '5000000000 of the smallest units of an asset this wallet has no name for (cccccccc…)';
  const s = scope({
    signed: [coin({ asset: Z, value: '5000000000', sighash: 0x83, sighashName: 'single|anyonecanpay', output: 0, thisInputOnly: true })],
    outputs: [out(0, { mine: true, asset: Z, value: '5000000000' })],
    covered: [0], balance: { [Z]: '0' }, coversAllOutputs: false, coversAllInputs: false,
  });
  const r = rows(s);
  assert.deepEqual(r[1], ['Your coin it spends', NONAME]);
  assert.deepEqual(r[2], ['The one payment it covers', NONAME + ' to this wallet']);
  assert.deepEqual(r[3], ['Note', 'It stays valid until this coin is spent: to cancel the order, send all of that asset to yourself, which spends this coin too.']);
  const all = scope({ signed: [coin()], balance: { [G]: '-1', [Z]: '5000000000' }, fees: [{ asset: Z, value: '5000000000' }],
    issuances: [{ index: 1, asset: Z, amount: null, token: U, tokenAmount: '0', reissuance: true }] });
  const a = rows(all);
  assert.ok(a.some(([k, v]) => k === 'You receive' && v === NONAME));
  assert.ok(a.some(([k, v]) => k === 'Network fee' && v === SCOPE_WORDS.feeOf(NONAME)));
  assert.ok(a.some(([k, v]) => k === 'Note' && v === 'Another coin in this transaction creates a hidden amount of an asset this wallet has no name for (cccccccc…); none of yours are used for it.'));
  assert.ok(!a.some(([, v]) => /cccccccc… /.test(v)), 'never the id as if it were a name');
});

test('a name the wallet has is the name, whatever it looks like', () => {
  const s = scope({ signed: [coin({ asset: Q, value: '100000000' })], balance: { [Q]: '-100000000' }, fees: [{ asset: Q, value: '100000' }] });
  assert.deepEqual(rows(s), [['You send', '1 abcdef12…'], ['Network fee', SCOPE_WORDS.feeOf('0.001 abcdef12…')]]);
});

test('a relative lock on the signed coin, and a lock time, in plain words', () => {
  const blocks = scope({ signed: [coin({ relativeLock: { blocks: 10 } })], balance: { [G]: '-1' } });
  assert.ok(rows(blocks).some(([k, v]) => k === 'Note' && v === 'This transaction cannot confirm until 10 blocks after your coin of 10 GOLD confirmed.'));
  const time = scope({ signed: [coin({ relativeLock: { seconds: 5120 } })], balance: { [G]: '-1' }, lockTime: 800000, lockTimeBinds: true });
  const r = rows(time);
  assert.ok(r.some(([k, v]) => k === 'Note' && v === 'This transaction cannot confirm until about 85 minutes after your coin of 10 GOLD confirmed.'));
  assert.deepEqual(r.at(-1), ['Note', 'It cannot be confirmed until after block 800000.']);
});

test('a lock time no node enforces (every sequence final) is not said', () => {
  const s = scope({ signed: [coin()], balance: { [G]: '-1' }, lockTime: 216, lockTimeBinds: false });
  assert.ok(!rows(s).some(([, v]) => /cannot be confirmed until/.test(v)));
});

test('no fee output under signatures that cover every output: no fee, not a fee someone else sets', () => {
  const all = scope({ signed: [coin()], balance: { [G]: '-1' } });
  assert.deepEqual(rows(all).filter(([k]) => k === 'Network fee'), [['Network fee', SCOPE_WORDS.feeNone]]);
  const one = scope({ signed: [coin({ sighash: 0x03, output: 0 })], outputs: [out(0, {})], covered: [0], coversAllOutputs: false, balance: { [G]: '-1' } });
  assert.deepEqual(rows(one).filter(([k]) => k === 'Network fee'), [['Network fee', SCOPE_WORDS.feeFree]]);
});

test('allowSighash as the kit takes it', () => {
  assert.deepEqual(allowList(null), []);
  assert.deepEqual(allowList('single|anyonecanpay'), ['single|anyonecanpay']);
  assert.deepEqual(allowList(['single', 'all|anyonecanpay']), ['single', 'all|anyonecanpay']);
});

test('the kit\'s refusal codes in the wallets\' words', () => {
  assert.equal(refusalWords({ code: 'witness-utxo-mismatch', input: 0 }), "input 0 describes this wallet's coin differently from the coin the wallet holds; it signs nothing");
  assert.equal(refusalWords({ code: 'sighash-not-allowed', input: 1, sighash: 0x83, sighashName: 'single|anyonecanpay' }), 'input 1 asks for a signature with hash type single|anyonecanpay, which the site did not declare (allowSighash: "single|anyonecanpay")');
  assert.equal(refusalWords({ code: 'fee-not-explicit', input: 5 }), 'output 5 is a network fee whose amount this wallet cannot read; it signs nothing');
  assert.equal(refusalWords({ code: 'sighash-name-covers-no-output', name: 'none' }), 'allowSighash: "none" covers no output, and this wallet never signs it');
  assert.equal(refusalWords({ code: 'something-new', message: 'the kit\'s sentence' }), 'the kit\'s sentence');
  assert.deepEqual(kitRefusal(new Error(JSON.stringify({ refusal: { code: 'digest-mismatch' } }))), { code: 'digest-mismatch' });
  assert.equal(kitRefusal(new Error('No signature added')), null);
});

test('the approval\'s words carry none of default mode\'s developer words', () => {
  const texts = Object.values(SCOPE_WORDS).map((w) => (typeof w === 'function' ? w('X', 'Y') : w));
  for (const s of [{ output: 0, thisInputOnly: true }, { output: 0 }, { output: null, thisInputOnly: true }]) texts.push(scopeWords(s));
  for (const t of texts) assert.deepEqual(forbiddenIn(t), [], t);
});
