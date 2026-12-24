// On-chain covenant fills in default mode (sequentia-extension#96):
// src/onchain-wallet.js (service worker), src/onchain-hook.js (popup/follower/site-trade),
// integration with vendor/user-trade.js and background trade-follow (src/trade-follow.js,
// src/bg-trades.js).
//   node --test test/onchain-trade.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeOnchainWallet } from '../src/onchain-wallet.js';
import { makeOnchainDeps } from '../src/onchain-hook.js';
import { makeFollower, backgroundDeps, tradesKey } from '../src/trade-follow.js';
import { makeConductor } from '../src/bg-trades.js';
import { tradeLife } from '../src/trade-lifecycle.js';
import { isWalletStopped } from '../src/wallet-stopped.js';
import { ESPLORA, BASE, DEFAULT_FEERATE, EXCHANGE_RATE_SCALE } from '../src/config.js';
import { createEngine } from '../vendor/user-trade.js';
import { EST_FILL_VSIZE } from '../vendor/user-onchain.js';
import { planPlaceOrder, buildCovenantTerms } from '../vendor/covenant-order.js';
import { buildCovenantOffer } from '../vendor/covenant-flow.js';
import * as seqob from '../vendor/seqob.js';

const GENESIS = 'ddd11d54c87a2bd94400fd31ce05d8e1110bb4b78e7103f738342086fc4ea92e';
const PAY = '2a515539da5e6a60caa7766ecd65bac0c10d15717ddd2088844ba58f4d04b9de';   // USDX (display)
const RECV = '3a0f9192219db59f8d7f87d93ac6311095dfe1255d149727b87baaa7d2cc71a1';  // GOLD (display)
const OTHER = 'e39685e718516156679088d9400d11a1eb82bf7cc27c5b9f5a614b8c91246d13'; // EURX (display)
const rev = (h) => h.match(/../g).reverse().join('');

const COV_TXID = '11'.repeat(32);
const COV_VOUT = 0;
const FILL_TXID = '22'.repeat(32);
const UTXO1_TXID = '33'.repeat(32);
const UTXO2_TXID = '44'.repeat(32);
const BLINDED_TXID = '55'.repeat(32);
const MAKER_PROG = 'aa'.repeat(32);
const MAKER_X = 'bb'.repeat(32);
const MAKER_PRIV = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const MAKER_PUB = '02' + 'cc'.repeat(32);

function makeCovenantFixture({
  sellAtoms = 100_000_000n,
  rateNum = 2n,
  rateDen = 1n,
  minLot = 10_000_000n,
  internalKey = null,
} = {}) {
  const plan = planPlaceOrder({
    assetA: rev(RECV),
    assetB: rev(PAY),
    sellAtoms,
    rateNum,
    rateDen,
    minLot,
    expiryLocktime: 1_900_000_000,
    makerProg: MAKER_PROG,
    makerX: MAKER_X,
  });
  const covenant = buildCovenantTerms(plan.order, COV_TXID, COV_VOUT, plan.tap);
  if (internalKey) covenant.internal_key = internalKey;
  const offer = buildCovenantOffer({
    assetA: RECV,
    assetB: PAY,
    sellAtoms,
    recvAtoms: plan.requiredBForFull,
    covenant,
    makerPubkey: MAKER_PUB,
    offerId: '0123456789abcdef0123456789abcdef',
    nowUnix: 1_700_000_000,
    ttlSecs: 3600,
    allowPartial: true,
    minLot,
  });
  const signed = seqob.signOffer(offer, MAKER_PRIV);
  const raw = JSON.parse(JSON.stringify(signed));
  const bookOffer = { ...signed, _verified: true, _relayJson: raw, _status: { active_amount: String(sellAtoms) } };
  return { plan, covenant: signed.covenant, bookOffer };
}

function makeUtxo({ txid, vout = 0, asset, value, explicit = true, chain = 0, index = 0 }) {
  return {
    outpoint: () => ({ txid: () => ({ toString: () => txid }), vout: () => vout }),
    unblinded: () => ({
      asset: () => ({ toString: () => asset }),
      value: () => BigInt(value),
      isExplicit: () => explicit,
    }),
    scriptPubkey: () => ({ toString: () => '0014' + '11'.repeat(20) }),
    extInt: () => chain,
    wildcardIndex: () => index,
  };
}

function memStore() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    dump: () => Object.fromEntries(m),
  };
}

function makeWorld(over = {}) {
  const fix = over.fixture || makeCovenantFixture();
  const events = [];
  const state = {
    live: true,
    gen: 1,
    broadcasts: [],
    heldTxs: [],
    synced: 0,
    builds: 0,
    utxos: over.utxos || [
      makeUtxo({ txid: UTXO1_TXID, vout: 0, asset: PAY, value: 500_000_000n, explicit: true }),
      makeUtxo({ txid: BLINDED_TXID, vout: 0, asset: PAY, value: 900_000_000n, explicit: false }),
    ],
    covUtxo: over.covUtxo !== undefined ? over.covUtxo : {
      scriptpubkey: fix.plan.spkHex,
      asset: RECV,
      value: Number(fix.plan.sellAtoms),
    },
    txStatuses: over.txStatuses || {},
    outspends: over.outspends || {},
    anchors: over.anchors || {},
    broadcastResponse: over.broadcastResponse || null,
  };

  const jsonResp = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  });

  const fetchFn = async (url, init = {}) => {
    if (over.fetchHook) {
      const h = await over.fetchHook(url, init);
      if (h) return h;
    }
    if (url === `${ESPLORA}/tx` && init.method === 'POST') {
      events.push('broadcast');
      state.broadcasts.push(init.body);
      if (state.broadcastResponse) return state.broadcastResponse(init.body);
      return jsonResp(FILL_TXID, 200);
    }
    if (url === `${ESPLORA}/tx/${COV_TXID}`) {
      if (!state.covUtxo) return jsonResp('not found', 404);
      return jsonResp({ vout: [state.covUtxo] }, 200);
    }
    if (url.startsWith(`${ESPLORA}/tx/`) && url.includes('/outspend/')) {
      const key = url.slice(`${ESPLORA}/tx/`.length);
      return jsonResp(state.outspends[key] || { spent: false }, 200);
    }
    if (url.startsWith(`${ESPLORA}/tx/`)) {
      const id = url.slice(`${ESPLORA}/tx/`.length);
      if (!state.txStatuses[id]) return jsonResp('not found', 404);
      return jsonResp({ status: state.txStatuses[id] }, 200);
    }
    if (url.startsWith(`${BASE}/lsp/anchor?tx=`)) {
      const id = decodeURIComponent(url.slice(`${BASE}/lsp/anchor?tx=`.length));
      return jsonResp(state.anchors[id] || {
        ok: true, on_active_chain: true, anchor_height: 100, anchor_status: 'ok',
        posfinal: true, pos_anchor_status: 'standing', unresolvedconflict: false,
        chain_operational: true, anchordepth: 2,
      }, 200);
    }
    throw new Error('unexpected fetch: ' + url);
  };

  const feeRate = over.feeRate || ((asset) => {
    if (asset === PAY) return 100_000_000n;
    throw new Error('no fee rate');
  });

  const walletAsk = makeOnchainWallet({
    wasm: {
      buildCovenantFillTx: async (full) => {
        events.push('build');
        state.builds++;
        assert.equal(full.mnemonic, 'abandon '.repeat(11) + 'about');
        return { rawHex: '02000000' + 'ab'.repeat(40), txid: FILL_TXID };
      },
      Transaction: class FakeTx { constructor(hex) { this.hex = hex; } },
    },
    wollet: () => ({ utxos: () => state.utxos }),
    network: () => 'testnet',
    mnemonic: () => 'abandon '.repeat(11) + 'about',
    receiveAddress: () => 'tb1qreceive000000000000000000000000000000000',
    withWollet: (fn) => Promise.resolve().then(fn),
    holdOwnTx: (tx, where, gen) => { events.push('holdOwnTx'); state.heldTxs.push({ tx, where, gen }); },
    walletGen: () => state.gen,
    walletKey: () => 'wallet-stable-key-1',
    sync: async () => { state.synced++; },
    onchainLess: over.onchainLess || (async (_asset, atoms) => atoms),
    frozenOnchain: over.frozenOnchain || (async () => 0n),
    feeRate,
    fetchFn,
    now: over.now,
  });

  const guard = () => state.live;
  const req = (method, params) => walletAsk(method, params, guard);
  const deps = makeOnchainDeps({
    ask: req,
    check: over.check || (() => { if (!state.live) throw Object.assign(new Error('wallet stopped'), { code: 'wallet_stopped' }); }),
    depth: () => 0,
    fetchFn,
  });

  return { fix, state, events, walletAsk, guard, req, deps, fetchFn };
}

test('default Trade tab engine quotes and fills an on-chain covenant-only pair end to end', async () => {
  const w = makeWorld();
  const store = memStore();
  const engine = createEngine({
    leaves: { command: async () => [] },
    fetchJson: async () => { throw new Error('no makers'); },
    makers: () => [],
    relayBook: async () => [w.fix.bookOffer],
    admitted: async () => ({
      pairs: { chains: { [GENESIS]: { pairs: [{ pay: PAY, receive: RECV, sources: ['onchain-fill'] }] } } },
      genesis: GENESIS,
    }),
    btc: null,
    onchain: w.deps,
    store,
    tag: () => 'w1',
  });

  const q = await engine.quote({ payAsset: PAY, receiveAsset: RECV, amount: '100000000' });
  assert.equal(q.ok, true, q.why);
  assert.equal(q.ticket.source, 'onchain-fill');
  assert.equal(q.ticket.payAsset, PAY);
  assert.equal(q.ticket.receiveAsset, RECV);
  assert.ok(BigInt(q.ticket.amountOut) > 0n);
  assert.ok(BigInt(q.ticket.amountIn) <= 100_000_000n);
  assert.equal(q.ticket.fees.length, 1);
  assert.equal(q.ticket.fees[0].asset, PAY);

  // Confirm: verify onTxid persists txid & ownInputs BEFORE broadcast runs.
  const origSetItem = store.setItem;
  store.setItem = (k, v) => {
    origSetItem(k, v);
    const list = JSON.parse(v);
    if (Array.isArray(list) && list.some((r) => r.txid === FILL_TXID) && w.state.broadcasts.length === 0) {
      w.events.push('persisted-txid-before-broadcast');
    }
  };

  const rec = await engine.confirm(q.choice, q.ticket);
  assert.equal(rec.state, 'sent');
  assert.equal(rec.source, 'onchain-fill');
  assert.equal(rec.txid, FILL_TXID);
  assert.deepEqual(rec.ownInputs, [{ txid: UTXO1_TXID, vout: 0 }]);
  assert.equal(w.state.broadcasts.length, 1);
  assert.equal(w.state.heldTxs.length, 1);
  assert.equal(w.state.heldTxs[0].where, 'onchain-fill');
  assert.equal(w.state.synced, 1);
  assert.ok(
    w.events.indexOf('persisted-txid-before-broadcast') !== -1 &&
    w.events.indexOf('persisted-txid-before-broadcast') < w.events.indexOf('broadcast'),
    'txid must be persisted in trade store before broadcast: ' + JSON.stringify(w.events),
  );

  // Advance pending -> final -> settled with chainFinal: true.
  w.state.txStatuses[FILL_TXID] = { confirmed: false };
  const pending = await engine.advance(rec);
  assert.equal(pending.state, 'sent');
  assert.equal(pending.chainState, 'pending');

  w.state.txStatuses[FILL_TXID] = { confirmed: true, block_height: 101 };
  const settled = await engine.advance(pending);
  assert.equal(settled.state, 'settled');
  assert.equal(settled.chainFinal, true);
  assert.equal(settled.chainState, 'final');
});

test('advanceOnchain marks trade returned when tx is 404 and own input is confirmed spent elsewhere', async () => {
  const w = makeWorld({
    outspends: {
      [`${UTXO1_TXID}/outspend/0`]: { spent: true, txid: '99'.repeat(32), status: { confirmed: true } },
    },
  });
  const store = memStore();
  const rec = {
    id: 't-cancelled', source: 'onchain-fill', state: 'sent', txid: FILL_TXID,
    ownInputs: [{ txid: UTXO1_TXID, vout: 0 }],
    ticket: { payAsset: PAY, receiveAsset: RECV, amountIn: '100', amountOut: '50', fees: [] },
    at: Date.now(), sentAt: Date.now(),
  };
  store.setItem(tradesKey('w1'), JSON.stringify([rec]));
  const engine = createEngine({
    leaves: { command: async () => [] },
    onchain: w.deps,
    store,
    tag: () => 'w1',
  });
  const after = await engine.advance(rec);
  assert.equal(after.state, 'returned');
});

test('balance excludes blinded coins, subtracts pending boards and frozen on-chain balance', async () => {
  const w = makeWorld({
    onchainLess: async (_asset, atoms) => atoms - 100_000_000n,
    frozenOnchain: async () => 50_000_000n,
  });
  // Explicit = 500M (blinded 900M ignored), less 100M board = 400M, less 50M frozen = 350M.
  assert.equal(await w.deps.balance(PAY), 350_000_000n);
  // Clamps at 0 when frozen exceeds explicit balance.
  const w2 = makeWorld({ frozenOnchain: async () => 999_000_000n });
  assert.equal(await w2.deps.balance(PAY), 0n);
  // Invalid asset id returns 0n.
  assert.equal(await w.deps.balance('not-hex'), 0n);
});

test('wallet stop or onTxid failure between take and send drops the tx unsent', async () => {
  const w = makeWorld();
  const matched = {
    resting_is_covenant: true,
    covenant: w.fix.covenant,
    covenant_locked: String(w.fix.plan.sellAtoms),
    fill_base_amount: '20000000',
  };
  const fee = await w.deps.fee(PAY);

  // onTxid throws -> drop is sent, nothing broadcast, error marked refused.
  await assert.rejects(
    w.deps.take(matched, { fee, onTxid: () => { throw new Error('storage full'); } }),
    (e) => e.kind === 'refused' && /storage full/.test(e.message),
  );
  assert.equal(w.state.broadcasts.length, 0);

  // Wallet stops inside onTxid -> walletStopped propagates, nothing broadcast.
  const life = tradeLife();
  const deps2 = makeOnchainDeps({
    ask: w.req,
    check: () => life.check(),
    depth: () => 0,
    fetchFn: w.fetchFn,
  });
  await assert.rejects(
    deps2.take(matched, { fee, onTxid: () => { w.state.live = false; life.stop(); } }),
    isWalletStopped,
  );
  assert.equal(w.state.broadcasts.length, 0);
});

test('async storage flush must succeed before broadcast and failure drops the tx unsent', async () => {
  const matchedOf = (w) => ({
    resting_is_covenant: true,
    covenant: w.fix.covenant,
    covenant_locked: String(w.fix.plan.sellAtoms),
    fill_base_amount: '20000000',
  });

  // 1. Failing durable flush drops the fill and never broadcasts.
  {
    const w = makeWorld();
    const deps = makeOnchainDeps({
      ask: w.req,
      flush: async () => { throw new Error('storage write failed'); },
      depth: () => 0,
      fetchFn: w.fetchFn,
    });
    const fee = await deps.fee(PAY);
    await assert.rejects(
      deps.take(matchedOf(w), { fee, onTxid: () => {} }),
      (e) => e.kind === 'refused' && /storage write failed/.test(e.message),
    );
    assert.equal(w.state.broadcasts.length, 0);
  }

  // 2. Async durable flush completes strictly before broadcast begins.
  {
    const w = makeWorld();
    const deps = makeOnchainDeps({
      ask: w.req,
      flush: async () => {
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(w.state.broadcasts.length, 0, 'broadcast must wait for durable flush');
        w.events.push('flushed');
      },
      depth: () => 0,
      fetchFn: w.fetchFn,
    });
    const fee = await deps.fee(PAY);
    const r = await deps.take(matchedOf(w), { fee, onTxid: () => w.events.push('onTxid') });
    assert.equal(r.txid, FILL_TXID);
    assert.ok(w.events.indexOf('onTxid') < w.events.indexOf('flushed'));
    assert.ok(w.events.indexOf('flushed') < w.events.indexOf('broadcast'));
  }

  // 3. Malformed empty-string covenant_vout is rejected before touching wollet.
  {
    const w = makeWorld();
    const bad = {
      resting_is_covenant: true,
      covenant: { ...w.fix.covenant, covenant_vout: '' },
      covenant_locked: String(w.fix.plan.sellAtoms),
      fill_base_amount: '20000000',
    };
    const r = await w.req('take', { matched: bad });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'refused');
    assert.equal(w.state.builds, 0);
  }
});

test('take fails closed before signing on fee abuse, stale/missing UTXO, SPK mismatch, or non-NUMS covenant', async () => {
  const baseFee = (BigInt(DEFAULT_FEERATE) * EST_FILL_VSIZE / 1000n) * BigInt(EXCHANGE_RATE_SCALE) / 100_000_000n;
  const goodMatched = (fix) => ({
    resting_is_covenant: true,
    covenant: fix.covenant,
    covenant_locked: String(fix.plan.sellAtoms),
    fill_base_amount: '20000000',
  });

  // 1. Mismatched fee asset (trying to pay fee in covenant asset A or unrelated asset).
  {
    const w = makeWorld();
    const r = await w.req('take', { matched: goodMatched(w.fix), fee: { asset: RECV, atoms: String(baseFee) } });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'refused');
    assert.equal(w.state.builds, 0);
  }
  // 2. Zero / negative fee.
  {
    const w = makeWorld();
    const r = await w.req('take', { matched: goodMatched(w.fix), fee: { asset: PAY, atoms: '0' } });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'refused');
    assert.equal(w.state.builds, 0);
  }
  // 3. Inflated fee (> 2x expected).
  {
    const w = makeWorld();
    const r = await w.req('take', { matched: goodMatched(w.fix), fee: { asset: PAY, atoms: String(baseFee * 3n) } });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'refused');
    assert.match(r.error.message, /exceeds current rate bound/);
    assert.equal(w.state.builds, 0);
  }
  // 4. Covenant UTXO 404 on Esplora.
  {
    const w = makeWorld({ covUtxo: null });
    const r = await w.req('take', { matched: goodMatched(w.fix), fee: { asset: PAY, atoms: String(baseFee) } });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'refused');
    assert.equal(w.state.builds, 0);
  }
  // 5. Tampered on-chain scriptPubKey.
  {
    const w = makeWorld();
    w.state.covUtxo = { scriptpubkey: '5120' + 'ff'.repeat(32), asset: RECV, value: Number(w.fix.plan.sellAtoms) };
    const r = await w.req('take', { matched: goodMatched(w.fix), fee: { asset: PAY, atoms: String(baseFee) } });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'refused');
    assert.equal(w.state.builds, 0);
  }
  // 6. Wrong UTXO asset on chain.
  {
    const w = makeWorld();
    w.state.covUtxo = { scriptpubkey: w.fix.plan.spkHex, asset: OTHER, value: Number(w.fix.plan.sellAtoms) };
    const r = await w.req('take', { matched: goodMatched(w.fix), fee: { asset: PAY, atoms: String(baseFee) } });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'refused');
    assert.equal(w.state.builds, 0);
  }
  // 7. On-chain UTXO holds less than requested fill_base_amount.
  {
    const w = makeWorld();
    w.state.covUtxo = { scriptpubkey: w.fix.plan.spkHex, asset: RECV, value: 10_000_000 };
    const r = await w.req('take', { matched: goodMatched(w.fix), fee: { asset: PAY, atoms: String(baseFee) } });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'refused');
    assert.equal(w.state.builds, 0);
  }
  // 8. Non-NUMS internal key (maker-cancellable covenant refused in user mode).
  {
    const nonNums = makeCovenantFixture({ internalKey: '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' });
    const w = makeWorld({ fixture: nonNums });
    const r = await w.req('take', { matched: goodMatched(nonNums), fee: { asset: PAY, atoms: String(baseFee) } });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'refused');
    assert.equal(w.state.builds, 0);
  }
  // 9. Undisclosed (blinded) asset commitment on covenant output (missing `asset`).
  {
    const w = makeWorld();
    w.state.covUtxo = { scriptpubkey: w.fix.plan.spkHex, assetcommitment: '0a' + '11'.repeat(32), value: Number(w.fix.plan.sellAtoms) };
    const r = await w.req('take', { matched: goodMatched(w.fix), fee: { asset: PAY, atoms: String(baseFee) } });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'refused');
    assert.equal(w.state.builds, 0);
  }
  // 10. Already-spent covenant output rejected before signing.
  {
    const w = makeWorld({
      outspends: { [`${COV_TXID}/outspend/${COV_VOUT}`]: { spent: true, txid: '88'.repeat(32) } },
    });
    const r = await w.req('take', { matched: goodMatched(w.fix), fee: { asset: PAY, atoms: String(baseFee) } });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'refused');
    assert.equal(w.state.builds, 0);
  }
  // 11. Outspend endpoint 503 fails closed before signing.
  {
    const w = makeWorld({
      fetchHook: async (url) => (url.includes('/outspend/') ? { ok: false, status: 503, json: async () => ({}) } : null),
    });
    const r = await w.req('take', { matched: goodMatched(w.fix), fee: { asset: PAY, atoms: String(baseFee) } });
    assert.equal(r.ok, false);
    assert.equal(w.state.builds, 0);
  }
  // 12. Pending-board / frozen-balance deduction blocks signing when available < credit + fee.
  {
    const w = makeWorld({ onchainLess: async () => 0n });
    const r = await w.req('take', { matched: goodMatched(w.fix), fee: { asset: PAY, atoms: String(baseFee) } });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'refused');
    assert.equal(w.state.builds, 0);
  }
});

test('broadcastAnswer handling: already-in-mempool succeeds, node refusal frees spent UTXO, 502 keeps uncertain', async () => {
  const matchedOf = (w) => ({
    resting_is_covenant: true,
    covenant: w.fix.covenant,
    covenant_locked: String(w.fix.plan.sellAtoms),
    fill_base_amount: '20000000',
  });

  // Already in mempool -> succeeds and applies holdOwnTx.
  {
    const w = makeWorld({
      broadcastResponse: () => ({ ok: false, status: 400, text: async () => 'sendrawtransaction RPC error: txn-already-in-mempool' }),
    });
    const fee = await w.deps.fee(PAY);
    const r = await w.deps.take(matchedOf(w), { fee });
    assert.equal(r.txid, FILL_TXID);
    assert.equal(w.state.heldTxs.length, 1);
  }

  // Node refusal -> kind: 'refused' AND UTXO is unmarked from spent so balance stays full.
  {
    const w = makeWorld({
      broadcastResponse: () => ({ ok: false, status: 400, text: async () => 'sendrawtransaction RPC error: bad-txns-inputs-missingorspent' }),
    });
    const fee = await w.deps.fee(PAY);
    await assert.rejects(w.deps.take(matchedOf(w), { fee }), (e) => e.kind === 'refused');
    assert.equal(await w.deps.balance(PAY), 500_000_000n, 'refused fill must not keep UTXO locked in spent map');
  }

  // Explorer 502 outage (even if body mentions sendrawtransaction) -> non-refused error AND
  // UTXO remains held in spent map across wallet lock/reopen (gen increment).
  {
    const w = makeWorld({
      broadcastResponse: () => ({ ok: false, status: 502, text: async () => 'sendrawtransaction upstream timeout' }),
    });
    const fee = await w.deps.fee(PAY);
    await assert.rejects(w.deps.take(matchedOf(w), { fee }), (e) => e.kind !== 'refused');
    assert.equal(await w.deps.balance(PAY), 0n, 'uncertain broadcast must hold UTXO out of spendable balance');
    // Simulate lock + reopen of the same wallet (gen increments, walletKey stays stable).
    w.state.gen += 1;
    assert.equal(await w.deps.balance(PAY), 0n, 'uncertain input reservation must survive wallet reopen');
  }

  // Already in block chain (-27) -> succeeds and applies holdOwnTx (never refused).
  {
    const w = makeWorld({
      broadcastResponse: () => ({ ok: false, status: 400, text: async () => 'sendrawtransaction RPC error: -27: Transaction already in block chain' }),
    });
    const fee = await w.deps.fee(PAY);
    const r = await w.deps.take(matchedOf(w), { fee });
    assert.equal(r.txid, FILL_TXID);
    assert.equal(w.state.heldTxs.length, 1);
  }

  // Explorer returning an unrelated 64-hex txid in HTTP 200 body cannot replace signed txid.
  {
    const w = makeWorld({
      broadcastResponse: () => ({ ok: true, status: 200, text: async () => 'ff'.repeat(32) }),
    });
    const fee = await w.deps.fee(PAY);
    const r = await w.deps.take(matchedOf(w), { fee });
    assert.equal(r.txid, FILL_TXID);
  }
});

test('background follower advances an onchain-fill trade after popup closes and enforces wallet-stopped gate', async () => {
  const store = memStore();
  const rec = {
    id: 'bg-oc-1', source: 'onchain-fill', state: 'sent', txid: FILL_TXID,
    ownInputs: [{ txid: UTXO1_TXID, vout: 0 }],
    ticket: { payAsset: PAY, receiveAsset: RECV, amountIn: '40000000', amountOut: '20000000', fees: [] },
    at: Date.now(), sentAt: Date.now(),
  };
  store.setItem(tradesKey('w1'), JSON.stringify([rec]));

  const w = makeWorld({
    txStatuses: { [FILL_TXID]: { confirmed: true, block_height: 120 } },
  });

  const onchainCalls = [];
  let tag = 'w1';
  const conductor = makeConductor({
    unlocked: async () => true,
    walletTag: async () => tag,
    operator: async () => ({ server: 'https://arca.example' }),
    token: () => 'tok-1',
    pass: async () => ({ ran: true, why: 'done', open: 0, fast: false }),
    tellStop: async () => {},
    leaf: async () => ({ server_info: { fills: { anchor_depth: 0 } } }),
    ark: async () => null,
    restricted: async () => ({ ok: true, value: null }),
    onchain: async (method, params, o) => { onchainCalls.push({ method, params, tag: o.tag }); return w.req(method, params); },
    context: async () => ({ ark: false, held: {}, vesting: [], prices: {}, restricted: {} }),
    btcAtAddress: async () => '0',
    btcMove: async () => {},
    prepare: () => {},
    changed: () => {},
  });
  await conductor.kick('unlock');
  const wallet = { tag: 'w1', token: 'tok-1' };

  const locks = {
    request: async (_name, _opts, fn) => fn({}),
    query: async () => ({ pending: [] }),
  };
  const follower = makeFollower({
    createEngine,
    ask: (wl, op, payload) => conductor.answer({ wallet: wl, op, ...(payload || {}) }),
    depsOf: (wl, askFor) => backgroundDeps(wl, { ask: askFor, store, fetchFn: w.fetchFn, locks }),
    locks,
  });

  const res = await follower.pass(wallet);
  assert.equal(res.ran, true);
  assert.equal(res.moved, 1);
  assert.equal(res.open, 0);
  const after = JSON.parse(store.getItem(tradesKey('w1')))[0];
  assert.equal(after.state, 'settled');
  assert.equal(after.chainFinal, true);

  // Verify conductor gates background onchain asks on active wallet session.
  const bal = await conductor.answer({ wallet, op: 'onchain', method: 'balance', params: { asset: PAY } });
  assert.equal(bal.ok, true);
  assert.equal(onchainCalls.length, 1);
  await conductor.stop('lock');
  await assert.rejects(
    conductor.answer({ wallet, op: 'onchain', method: 'balance', params: { asset: PAY } }),
    isWalletStopped,
  );
});

test('popup, background follower, site-trade, conductor, and background service worker wire onchain', () => {
  const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
  assert.doesNotMatch(read('popup/popup.js'), /\bonchain:\s*null\b/);
  assert.doesNotMatch(read('src/trade-follow.js'), /\bonchain:\s*null\b/);
  assert.doesNotMatch(read('src/site-trade.js'), /\bonchain:\s*null\b/);
  assert.match(read('popup/popup.js'), /onchain: makeOnchainDeps\(\{\s*ask: \(method, params\) => trpc\('default\.onchain', \{ method, params \}\)/);
  assert.match(read('src/trade-follow.js'), /onchain: makeOnchainDeps\(\{\s*ask: \(method, params\) => ask\('onchain', \{ method, params \}\)/);
  assert.match(read('src/site-trade.js'), /export function setOnchain\(/);
  assert.match(read('src/bg-trades.js'), /case 'onchain': return await io\.onchain\(/);
  assert.match(read('background.js'), /'default\.onchain': async \(\{ method, params, tag, generation \}\) => \{\s*const guard = walletGuard\(generation\);\s*checkWallet\(generation\);\s*if \(tag !== await walletTagNow\(\)\) throw walletStopped\(\);/);
  assert.match(read('background.js'), /siteTrade\.setOnchain\(onchainFor\)/);
});
