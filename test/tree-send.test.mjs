// A default-mode payment to a receive code is held, where it is signed, to the fee its review showed
// (src/tree-send.js; the web wallet's send-fee-bound.test.mjs, #750).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { treeQuote, treeLines, treeSendArgs, sendOrReopen } from '../src/tree-send.js';
import { plainRefusal, FEE_OVER_REFUSAL } from '../src/leaf-profiles.js';
import { isReadOnly } from '../src/leaf-deadline.js';
import { DEFAULT_WORDS } from '../vendor/default-arca.js';
import { forbiddenIn } from '../vendor/user-trade.js';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const base = { request: 'code', atoms: 1000n, asset: 'aa', ticker: 'GOLD', precision: 0, held: 5000n, arriving: 0n };
const refusing = (e) => ({ ...base, quote: async () => { throw e; } });
const short = 'the wallet holds 900 of asset aa in live coins, and paying 1000 takes 1010';

test('the quoted fee is shown and is the most the send may take', async () => {
  let asked;
  const q = await treeQuote({ ...base, quote: async (a) => { asked = a; return { fee: '7' }; } });
  assert.deepEqual(asked, { request: 'code', amount: '1000', asset: 'aa' });
  assert.deepEqual(q, { fee: '7', waits: false });
  assert.deepEqual(treeLines({ ...q, atoms: 1000n, precision: 0, ticker: 'GOLD' }), ['Fee 7 GOLD', 'Total: 1007 GOLD', DEFAULT_WORDS.sendLine]);
  assert.deepEqual(treeSendArgs({ ...base, maxFee: q.fee }), { request: 'code', amount: '1000', asset: 'aa', max_fee: '7' });
});

test('no fee is a bound of nothing; no figure is no bound; malformed bounds throw', () => {
  for (const z of ['0', 0, 0n]) assert.equal(treeSendArgs({ ...base, maxFee: z }).max_fee, '0');
  assert.equal('max_fee' in treeSendArgs({ ...base, maxFee: null }), false);
  assert.equal('max_fee' in treeSendArgs({ ...base, maxFee: undefined }), false);
  for (const bad of ['', '   ', '-1', -1, -1n, '1.5', 1.5, NaN, true, 'abc']) {
    assert.throws(() => treeSendArgs({ ...base, maxFee: bad }), /invalid max_fee bound/);
  }
  assert.equal(treeLines({ fee: '0', atoms: 1n, precision: 0, ticker: 'GOLD' })[0], DEFAULT_WORDS.noFee);
  assert.equal(treeLines({ fee: null, atoms: 1n, precision: 0, ticker: 'GOLD' })[0], 'Fee: ' + DEFAULT_WORDS.feeKeptSome);
});

test('malformed or empty quoted fees are rejected instead of dropping the bound', async () => {
  for (const resp of [{ fee: '' }, { fee: '   ' }, { fee: '-1' }, { fee: 'abc' }, { fee: null }, {}, null]) {
    await assert.rejects(treeQuote({ ...base, quote: async () => resp }), /invalid fee/);
  }
});

test('a payment that waits for a round is reviewed, not refused', async () => {
  for (const kind of ['settle_first', 'planned']) {
    assert.deepEqual(await treeQuote(refusing({ kind, message: 'wait' })), { fee: null, waits: true });
  }
  assert.deepEqual(await treeQuote(refusing({ kind: 'in_channel', message: 'x', most: '1000', fee: '12' })), { fee: '12', waits: true });
  assert.deepEqual(await treeQuote(refusing({ kind: 'refused', message: short.replace('holds 900', 'holds 0') })), { fee: null, waits: true });
});

test('a payment the quote refuses is refused at the review', async () => {
  await assert.rejects(treeQuote(refusing({ kind: 'refused', message: short })), /You can send up to 890 GOLD/);
  await assert.rejects(treeQuote(refusing({ kind: 'in_channel', message: 'x', most: '800' })), /You can send up to 800 GOLD/);
  await assert.rejects(treeQuote(refusing(new Error('the receive request lapsed'))), /lapsed/);
});

test('a send refused for its fee is told apart, in plain words', () => {
  const p = plainRefusal({ kind: 'refused', message: "the payment's fee is 9 of asset aa, above the 7 allowed" });
  assert.equal(p.code, 'fee_over');
  assert.equal(p.message, FEE_OVER_REFUSAL);
  for (const s of [FEE_OVER_REFUSAL, DEFAULT_WORDS.feeRose]) assert.deepEqual(forbiddenIn(s), [], s);
});

test('sendOrReopen re-quotes on fee_over without double-sending, and propagates other errors', async () => {
  const plan = { ...base, maxFee: '7' };
  const calls = [];
  const ok = await sendOrReopen({
    plan,
    send: async (a) => { calls.push(a); },
    reviewAgain: async () => { throw new Error('must not re-quote on success'); },
    isFeeOver: (e) => plainRefusal(e).code === 'fee_over',
    note: DEFAULT_WORDS.feeRose,
  });
  assert.deepEqual(ok, { sent: true });
  assert.deepEqual(calls, [{ request: 'code', amount: '1000', asset: 'aa', max_fee: '7' }]);

  let sendCount = 0;
  let reviewCount = 0;
  const reopened = await sendOrReopen({
    plan,
    send: async () => {
      sendCount++;
      throw { kind: 'refused', message: "the payment's fee is 9 of asset aa, above the 7 allowed; no payment is signed" };
    },
    reviewAgain: async () => { reviewCount++; return { id: 'fresh-plan', fee: '9' }; },
    isFeeOver: (e) => plainRefusal(e).code === 'fee_over',
    note: DEFAULT_WORDS.feeRose,
  });
  assert.equal(sendCount, 1);
  assert.equal(reviewCount, 1);
  assert.deepEqual(reopened, { sent: false, again: { id: 'fresh-plan', fee: '9', note: DEFAULT_WORDS.feeRose } });

  await assert.rejects(sendOrReopen({
    plan,
    send: async () => { throw { kind: 'refused', message: 'the receive request lapsed' }; },
    reviewAgain: async () => { throw new Error('must not re-quote on unrelated refusal'); },
    isFeeOver: (e) => plainRefusal(e).code === 'fee_over',
    note: DEFAULT_WORDS.feeRose,
  }), { kind: 'refused', message: /lapsed/ });

  await assert.rejects(sendOrReopen({
    plan,
    send: async () => { throw { kind: 'refused', message: "the payment's fee is 9 of asset aa, above the 7 allowed; no payment is signed" }; },
    reviewAgain: async () => { throw new Error('re-quote failed'); },
    isFeeOver: (e) => plainRefusal(e).code === 'fee_over',
    note: DEFAULT_WORDS.feeRose,
  }), /re-quote failed/);
});

test('the quote is a read, asked without the upkeep’s releases; the review is shown again', () => {
  assert.equal(isReadOnly('run', { command: 'send_quote' }), true);
  assert.match(read('offscreen-leaves.js'), /const READS = new Set\([^)]*'send_quote'/);
  const dm = read('src/default-mode.js');
  assert.match(dm, /leaves\.ask\('send_quote', args\)/);
  assert.match(dm, /sendOrReopen\(/);
  assert.match(dm, /if \(!sent\.sent\) return \{ again: sent\.again \};/);
  assert.match(read('popup/popup.js'), /if \(r\.again\) \{ if \(document\.body\.contains\(m\)\) \{ m\.remove\(\); defaultReview\(r\.again\); \} return; \}/);
});
