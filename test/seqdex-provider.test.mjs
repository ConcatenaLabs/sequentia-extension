import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './regtest/sw-stubs.mjs';
import { handleDappRequest, publicErrorCode } from '../src/provider-router.js';
import { anyPendingApproval, decideApproval, requestApproval } from '../src/approvals.js';
import { grant } from '../src/permissions.js';
import { createSeqdexProvider } from '../src/seqdex-provider.js';

const origin = 'https://dex.example';
const asset = 'ab'.repeat(32), vault = '12'.repeat(32), txid = '34'.repeat(32), commitment = '56'.repeat(32);
const fee = { asset, atoms: '200' };
const spot = { base: asset, quote: 'BTC', offerId: 'offer-1', side: 'buy', takeBase: '10000' };
const paylock = { priceSat: '1000', feeMode: 'PREPAID_CREDIT' };
const covenant = { ...paylock, priceSatNum: '1', priceSatDen: '10', minLot: '6000', bond: { asset, atoms: '10' } };
const swap = { floor: 1000, deadline: 1012, fee, btcFeeSats: '120', confidential: false };
const state = { vault_id: vault, funding_epoch: '3', state_seq: '7', fee, margin_usd: '20000000000' };
const order = { market_id: 1, side: 'buy', type: 'market', size: '100000000', priced_in: 'BTC',
  price: '31000000000', price_decimals: 12, rest: false, reduce_only: false, leverage: 10 };
const base = { marketId: 1, delta: order.size, before: '0', price: '300000000000', aggressor: true };
const hedge = { marketId: 0, delta: '-3000000', before: '0', price: '10000000000000', aggressor: true };
const trade = { ...state, fills: [base, hedge], fee_bps: 2, settle_decimals: 6, fee: { asset, atoms: '600000' } };
const pledge = { ...state, fund_height: 1000, longstop: 5320, btc_price: hedge.price, btcFeeSats: '140' };
const account = {
  settle: { ticker: 'USDC', decimals: 6, balance: '125000000' }, realized_pnl_usd: '-123',
  collateral: [{ market_id: 3, balance: '200', init_bps: 8000, maint_bps: 9000 }],
  btc_pledge: { sats: '50000', credit_active: true },
  positions: [{ market_id: 0, size: '-3000000', entry_price: hedge.price, entry_funding: '-10' }],
};
const credits = { asset: 'BTC', creditAsset: asset, availableAtoms: '200', lockedAtoms: '50' };
const change = { asset, amount: '12345' };
const submitted = { txid }, pending = { state: 'pending', swapId: txid };
const requests = {
  dexFillPayLock: [{ ...spot, paylock }, swap, pending],
  dexSwapConfidentialBtc: [{ ...spot, paylock, side: 'sell' }, { ...swap, confidential: true }, pending],
  openPerpAccount: [change, { ...state, funding_epoch: '0', state_seq: '0' }, submitted],
  splicePerpAccount: [{ ...change, direction: 'withdraw' }, state, submitted],
  placePerpOrder: [order, trade, { filled: order.size, state_seq: '8' }],
  pledgePerpBtc: [{ sats: '50000' }, pledge, submitted],
  exitPerpAccount: [{}, { ...state, notional_usd: '600000000000' }, submitted],
};
const reads = { getPerpAccount: [{}, account], getFeeCreditStatus: [{ asset: 'BTC' }, credits] };
const all = { ...requests, ...reads };
const disconnected = { message: 'this site is not connected; call connect first' };
const locked = { message: 'the wallet is locked' };
const invalid = { code: 'INVALID_PARAMS' }, mismatch = { code: 'SEQDEX_MISMATCH' };
const failed = { code: 'SEQDEX_FAILED' }, unavailable = { code: 'SEQDEX_UNAVAILABLE' };

function harness() {
  const h = { generation: 1, connected: true, unlocked: true, opens: 0, prompts: [], confirms: [], prepares: [], backend: {} };
  for (const [method, [, review, result]] of Object.entries(requests)) {
    h.backend[method] = {
      prepare: async (intent) => {
        h.prepares.push(intent);
        return { params: intent.params, review, commitment, privateData: 'internal' };
      },
      confirm: async (payload) => {
        h.confirms.push(payload);
        return { ...result, privateData: 'internal' };
      },
    };
  }
  for (const [method, [, result]] of Object.entries(reads)) {
    h.backend[method] = async (intent) => {
      h.prepares.push(intent);
      return { ...result, privateData: 'internal' };
    };
  }
  h.deps = {
    backend: h.backend,
    requireConnected: async () => { if (!h.connected) throw new Error(disconnected.message); },
    unlocked: async () => h.unlocked,
    ensureOpen: async () => { h.opens++; },
    walletGen: () => h.generation,
    requestApproval: async (site, method, display, exec) => {
      h.prompts.push(display);
      return h.decide ? h.decide(display, exec) : exec(display.digest);
    },
  };
  h.run = (method, p = all[method][0], site = origin) => createSeqdexProvider(h.deps).request(site, method, p);
  return h;
}

test('router guards every method before wallet work and hides unconfigured capabilities', async () => {
  const caps = await handleDappRequest(origin, 'getCapabilities');
  const h = harness();
  const live = createSeqdexProvider(h.deps);
  assert.deepEqual(live.methods.sort(), Object.keys(all).sort());
  assert.deepEqual(live.features, ['paylock', 'confidential-btc', 'fee-credit', 'perp-vault', 'perp-btc-pairs']);
  for (const feature of live.features) assert.ok(!caps.features.includes(feature));
  for (const name of live.methods) {
    assert.ok(!caps.methods.includes(name));
    await assert.rejects(handleDappRequest(origin, name, null), disconnected);
  }
  await grant(origin);
  for (const [name, [params]] of Object.entries(all)) {
    await assert.rejects(handleDappRequest(origin, name, { hex: txid }), invalid);
    await assert.rejects(handleDappRequest(origin, name, params), locked);
  }
  await chrome.storage.session.set({ 'ext.session.mnemonic': 'unlocked' });
  try {
    for (const [name, [params]] of Object.entries(all)) {
      await assert.rejects(handleDappRequest(origin, name, params), unavailable);
    }
  } finally { await chrome.storage.session.remove('ext.session.mnemonic'); }
  assert.equal(anyPendingApproval(), null);
  for (const e of [invalid, unavailable, mismatch, failed]) assert.equal(publicErrorCode(e), e.code);
  delete h.backend.placePerpOrder.confirm;
  const partial = createSeqdexProvider(h.deps);
  assert.ok(!partial.methods.includes('placePerpOrder'));
  assert.ok(!partial.features.includes('perp-vault') && !partial.features.includes('perp-btc-pairs'));
  await assert.rejects(h.run('placePerpOrder'), unavailable);
  assert.equal(h.opens, 0);
});

test('each operation has a title and one approval binding the site, request and wallet plan', async () => {
  const titles = readFileSync(new URL('../approval/approval.js', import.meta.url), 'utf8');
  for (const [method, [params, review, result]] of Object.entries(requests)) {
    const h = harness();
    assert.ok(titles.includes(method + ": '"));
    assert.deepEqual(await h.run(method), result);
    assert.equal(h.prompts.length, 1);
    const d = h.prompts[0], rows = Object.fromEntries(d.rows);
    assert.equal(rows.Site, origin);
    assert.ok(rows.Action && d.warning);
    assert.match(d.digest, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(d), /privateData|internal|pset|sighash/i);
    assert.deepEqual(h.confirms, [{ origin, method, params, review, commitment, digest: d.digest }]);
    const reject = harness();
    reject.decide = () => { throw new Error('the user rejected the request'); };
    await assert.rejects(reject.run(method), /user rejected/);
    assert.deepEqual(reject.confirms, []);
  }
});

test('PayLock shows both chains, disclosure, reservation risk, and credit or drip fees', async () => {
  const h = harness();
  await h.run('dexFillPayLock', { ...spot, paylock_covenant: covenant });
  const d = h.prompts[0], rows = Object.fromEntries(d.rows);
  assert.match(rows.Action, /covenant/);
  assert.match(rows['You send'], /0.00001 BTC \(1000 sats\)/);
  assert.match(rows['You receive'], /10000 atoms/);
  assert.match(rows['Reservation bond'], /10 atoms/);
  assert.match(rows['Settlement fee'], /1000 BtcFeeCredit/);
  assert.match(rows['Bitcoin heights'], /1010.*1300/);
  assert.match(d.warning, /lose it/);
  await h.run('dexSwapConfidentialBtc');
  assert.match(h.prompts[1].warning, /public.*Sequentia leg is confidential.*reveals the BTC price/);
  assert.match(Object.fromEntries(h.prompts[1].rows)['You receive'], /1000 sats/);
  h.backend.dexFillPayLock.prepare = ({ params }) => ({ params, review: { ...swap, dripAtoms: '2' }, commitment });
  await h.run('dexFillPayLock', { ...spot, paylock: { ...paylock, feeMode: 'SEQ_DRIP' } });
  assert.match(Object.fromEntries(h.prompts[2].rows)['Settlement fee'], /2 atoms.*stakers/);
});

test('a BTC cross-pair goes through the real approval queue as one state step and one fee', async () => {
  const h = harness();
  h.deps.requestApproval = requestApproval;
  const result = h.run('placePerpOrder');
  await new Promise((resolve) => setImmediate(resolve));
  const pending = anyPendingApproval();
  assert.ok(pending);
  try {
    const d = pending.display, rows = Object.fromEntries(d.rows);
    assert.equal(rows.Market, 'ETH-BTC');
    assert.match(rows['ETH-USD'], /Buy 1 ETH at 3000 USD/);
    assert.match(rows['BTC-USD'], /Sell 0.03 BTC at 100000 USD/);
    assert.equal(rows['USD notional'], '3000 USD');
    assert.match(rows['BTC notional'], /3000000 sats/);
    assert.match(rows['Trading fee'], /600000 atoms/);
    assert.equal(rows.Leverage, '10x');
    assert.equal(rows['Available margin after'], '200 USD');
    assert.equal(rows['Next state'], '8');
    assert.match(d.warning, /One signature.*both legs.*atomic/);
    assert.equal(h.confirms.length, 0);
    await decideApproval(pending.id, true, d.digest);
    assert.deepEqual(await result, requests.placePerpOrder[2]);
    assert.equal(h.confirms.length, 1);
    assert.equal(anyPendingApproval(), null);
    await assert.rejects(decideApproval(pending.id, true, d.digest), /expired/);
  } finally {
    if (anyPendingApproval()) await decideApproval(pending.id, false);
  }
});

test('one USD leg, reduce-only sell, a non-eight-decimal market and half-away satoshi rounding', async () => {
  const h = harness();
  const prepare = (fills, atoms) => ({ params }) => ({ params, review: { ...trade, fills, fee: { asset, atoms } }, commitment });
  h.backend.placePerpOrder.prepare = prepare([{ ...base, delta: '-100000000', before: '100000000', aggressor: false }], '0');
  await h.run('placePerpOrder', { ...order, type: 'limit', rest: true, reduce_only: true, side: 'sell',
    priced_in: 'USD', price_decimals: 8, price: base.price });
  const d = h.prompts[0], rows = Object.fromEntries(d.rows);
  assert.equal(rows.Market, 'ETH-USD');
  assert.equal(rows['ETH position'], 'From long 1 to flat');
  assert.equal(rows['BTC-USD'], undefined);
  assert.doesNotMatch(d.warning, /both legs/);
  h.backend.placePerpOrder.prepare = prepare([
    { ...base, marketId: 2, delta: '-1', price: '50000000000' }, { ...hedge, delta: '1' },
  ], '0');
  h.backend.placePerpOrder.confirm = () => ({ filled: '1', state_seq: '8' });
  await h.run('placePerpOrder', { ...order, side: 'sell', market_id: 2, size: '1', price: '5000000000' });
  assert.match(Object.fromEntries(h.prompts[1].rows)['BTC-USD'], /Buy 0.00000001 BTC/);
});

test('only a full reduce-only close can unwind a different hedge after the ratio moves', async () => {
  const h = harness();
  const fills = [{ ...base, before: '-100000000' }, { ...hedge, before: '4000000', delta: '-4000000' }];
  const close = { ...order, reduce_only: true };
  const review = { ...trade, fills, fee: { asset, atoms: '800000' } };
  h.backend.placePerpOrder.prepare = ({ params }) => ({ params, review, commitment });
  await assert.rejects(h.run('placePerpOrder'), mismatch);
  await h.run('placePerpOrder', close);
  assert.match(h.prompts[0].warning, /closes both positions in full/);
  const rows = Object.fromEntries(h.prompts[0].rows);
  assert.match(rows['Fee rate'], /4000 USD/);
  assert.match(rows['BTC position'], /long 0.04 to flat/);
  fills[1].before = '5000000';
  await assert.rejects(h.run('placePerpOrder', close), mismatch);
  fills[1].before = '4000000';
  fills[1].aggressor = false;
  await assert.rejects(h.run('placePerpOrder', close), mismatch);
  review.fee.atoms = '600000';
  await h.run('placePerpOrder', close);
  assert.match(Object.fromEntries(h.prompts[1].rows)['Fee rate'], /3000 USD/);
});

test('collateral approvals show the change, the splice epoch, exact pledge heights and the exit wait', async () => {
  const h = harness();
  for (const name of ['openPerpAccount', 'splicePerpAccount', 'pledgePerpBtc', 'exitPerpAccount']) await h.run(name);
  const [open, splice, lock, exit] = h.prompts.map((d) => Object.fromEntries(d.rows));
  assert.match(open['Deposit into vault'], /12345 atoms/);
  assert.match(splice['Withdraw from vault'], /12345 atoms/);
  assert.equal(splice['Next funding epoch'], '4');
  assert.match(lock['Collateral locked'], /50000 sats/);
  assert.match(lock['Bitcoin heights'], /4312.*5032.*5320/);
  assert.match(h.prompts[2].warning, /locked.*seized.*30 to 32 days/);
  assert.match(exit.Action, /unilateral exit/);
  assert.match(h.prompts[3].warning, /120 Sequentia blocks.*extend the wait/);
});

test('private reads are silent and project only validated wallet data', async () => {
  const h = harness();
  for (const [name, [params, expected]] of Object.entries(reads)) {
    assert.deepEqual(await h.run(name), expected);
    assert.deepEqual(h.prepares.at(-1), { origin, method: name, params });
  }
  h.backend.getFeeCreditStatus = () => ({ ...credits, asset });
  await assert.rejects(h.run('getFeeCreditStatus'), failed);
  assert.equal((await h.run('getFeeCreditStatus', { asset: asset.toUpperCase() })).asset, asset);
  h.backend.getFeeCreditStatus = () => ({ ...credits, availableAtoms: 1.5 });
  await assert.rejects(h.run('getFeeCreditStatus'), failed);
  h.backend.getPerpAccount = () => ({ ...account, positions: [...account.positions, ...account.positions] });
  await assert.rejects(h.run('getPerpAccount'), failed);
  h.backend.getPerpAccount = () => { h.connected = false; return account; };
  await assert.rejects(h.run('getPerpAccount'), disconnected);
  assert.deepEqual(h.prompts, []);
  assert.deepEqual(h.confirms, []);
});

test('invalid inputs never open the wallet, ask for a quote or prompt', async () => {
  const h = harness();
  const bad = [null, 1, 1.1, 1n, true, [], {}, '', ' 1', '1 ', '1.0', '1e6', '01', '-0', '0', '-1', '+1', '18446744073709551616', '1'.repeat(500)];
  for (const v of bad) {
    await assert.rejects(h.run('openPerpAccount', { asset, amount: v }), invalid);
    await assert.rejects(h.run('dexFillPayLock', { ...spot, takeBase: v, paylock }), invalid);
    await assert.rejects(h.run('placePerpOrder', { ...order, size: v }), invalid);
  }
  for (const v of ['btc', 'BTC ', 'oamp:' + asset, asset + 'x', asset.slice(1), [asset], 12, null]) {
    await assert.rejects(h.run('getFeeCreditStatus', { asset: v }), invalid);
  }
  for (const params of [
    null, [], {}, { ...spot, paylock, quote: asset }, { ...spot, paylock, base: 'BTC' },
    { ...spot, paylock, offerId: 'offer\nplease' }, { ...spot, paylock, pset: 'data' },
    { ...spot, paylock, paylock_covenant: covenant }, { ...spot, paylock: { ...paylock, priceSat: '2100000000000001' } },
    { ...spot, paylock_covenant: { ...covenant, priceSat: '1001' } },
    { ...spot, paylock_covenant: { ...covenant, priceSatDen: '0' } },
    { ...spot, paylock_covenant: { ...covenant, minLot: '1' } },
    { ...spot, paylock_covenant: { ...covenant, bond: { asset: 'BTC', atoms: '1' } } },
  ]) await assert.rejects(h.run('dexFillPayLock', params), invalid);
  await assert.rejects(h.run('dexSwapConfidentialBtc', { ...spot, paylock_covenant: covenant }), invalid);
  await assert.rejects(h.run('dexSwapConfidentialBtc', { ...spot, paylock: { ...paylock, feeMode: 'SEQ_DRIP' } }), invalid);
  for (const patch of [
    { market_id: 0 }, { market_id: 25 }, { market_id: '1' }, { side: 'short' }, { leverage: 26 },
    { price: 1 }, { price_decimals: 8 }, { priced_in: asset }, { size: '10000000000000001' },
    { rest: true }, { reduce_only: 'false' }, { fills: [base] }, { digest: commitment },
  ]) await assert.rejects(h.run('placePerpOrder', { ...order, ...patch }), invalid);
  await assert.rejects(h.run('splicePerpAccount', { ...change, direction: 'exit' }), invalid);
  await assert.rejects(h.run('pledgePerpBtc', { sats: '49999' }), invalid);
  await assert.rejects(h.run('exitPerpAccount', { wait: 0 }), invalid);
  assert.equal(h.opens, 0);
  assert.deepEqual(h.prepares, []);
  assert.deepEqual(h.prompts, []);
});

test('mismatched terms, leg, hedge, cap, role, fee or vault state are refused before approval', async () => {
  const h = harness();
  const badQuote = async (method, review, params = all[method][0], quoted = params) => {
    h.backend[method].prepare = () => ({ params: quoted, review, commitment });
    await assert.rejects(h.run(method, params), mismatch);
  };
  await badQuote('dexFillPayLock', swap, { ...spot, paylock }, { ...spot, paylock, takeBase: '1' });
  await badQuote('dexSwapConfidentialBtc', swap);
  await badQuote('dexFillPayLock', { ...swap, deadline: 1000 });
  await badQuote('openPerpAccount', state);
  await badQuote('pledgePerpBtc', { ...pledge, longstop: 5319 });
  await badQuote('splicePerpAccount', { ...state, funding_epoch: '18446744073709551615' });
  await badQuote('exitPerpAccount', { ...requests.exitPerpAccount[1], fee: { asset, atoms: '-1' } });
  for (const fills of [
    [], [base], [hedge, base], [base, base], [base, hedge, hedge], [base, { ...hedge, delta: '3000000' }],
    [base, { ...hedge, delta: '-2999999' }], [base, { ...hedge, marketId: 2 }],
    [{ ...base, delta: '-100000000' }, hedge], [{ ...base, aggressor: 'yes' }, hedge],
  ]) await badQuote('placePerpOrder', { ...trade, fills });
  await badQuote('placePerpOrder', { ...trade, fee: { asset, atoms: '1200000' } });
  await badQuote('placePerpOrder', trade, { ...order, price: '29999999999' });
  await badQuote('placePerpOrder', trade, { ...order, reduce_only: true });
  await badQuote('placePerpOrder', { ...trade, state_seq: '18446744073709551615' });
  await badQuote('placePerpOrder', { ...trade, extra: txid });
  assert.deepEqual(h.prompts, []);
  assert.deepEqual(h.confirms, []);
});

test('confirmation requires the unchanged display, digest, wallet and grant', async () => {
  for (const [change, error] of [
    [() => null, mismatch], [() => txid, mismatch],
    [(h, d) => { d.rows[0][1] = 'another site'; return d.digest; }, mismatch],
    [(h, d) => { d.warning = ''; return d.digest; }, mismatch],
    [(h, d) => { h.generation++; return d.digest; }, mismatch],
    [(h, d) => { h.unlocked = false; return d.digest; }, locked],
    [(h, d) => { h.connected = false; return d.digest; }, disconnected],
  ]) {
    const h = harness();
    h.decide = (d, exec) => exec(change(h, d));
    await assert.rejects(h.run('placePerpOrder'), error);
    assert.deepEqual(h.confirms, []);
  }
});

test('the approval binds the normalized payload, origin and wallet commitment', async () => {
  const h = harness();
  const raw = { ...change, asset: asset.toUpperCase() };
  h.decide = (d, exec) => { raw.amount = '1'; return exec(d.digest); };
  await h.run('openPerpAccount', raw);
  assert.deepEqual(h.confirms[0].params, change);
  h.decide = null;
  await h.run('openPerpAccount');
  await h.run('openPerpAccount', raw);
  await h.run('openPerpAccount', change, 'https://other.example');
  h.backend.openPerpAccount.prepare = ({ params }) => ({ params, review: requests.openPerpAccount[1], commitment: txid });
  await h.run('openPerpAccount');
  const digests = h.prompts.map((d) => d.digest);
  assert.equal(digests[0], digests[1]);
  assert.equal(new Set(digests).size, 4);
});

test('missing receipts, incomplete hooks and private engine errors cannot produce success or leak details', async () => {
  const h = harness();
  const hook = h.backend.placePerpOrder;
  hook.confirm = async () => ({ ...requests.placePerpOrder[2], ok: false });
  await assert.rejects(h.run('placePerpOrder'), failed);
  hook.confirm = async () => ({ filled: '1', state_seq: '8' });
  await assert.rejects(h.run('placePerpOrder'), failed);
  hook.confirm = async () => { throw new Error('private data'); };
  await assert.rejects(h.run('placePerpOrder'), (e) => e.code === failed.code && !e.message.includes('private data'));
  hook.prepare = async () => { throw Object.assign(new Error('private data'), unavailable); };
  await assert.rejects(h.run('placePerpOrder'), (e) => e.code === unavailable.code && !e.message.includes('private data'));
  hook.prepare = ({ params }) => ({ params, review: trade });
  await assert.rejects(h.run('placePerpOrder'), mismatch);
  assert.equal(h.prompts.length, 3);
});
