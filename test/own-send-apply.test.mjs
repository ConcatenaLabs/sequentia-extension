// Own-send immediate apply (#254) and raw-hex broadcast tracking (#256).
//
// Proves with the real lwk_wasm kit and src/engine.js that:
//   - Passing a finalized PSET to wollet.applyTransaction fails, while passing
//     the extracted Transaction updates the wallet's coin view immediately before
//     any scan (confirmSend, sendToAddress, speedUp, broadcastRaw, sweepCredit,
//     dex.liftSameChain).
//   - broadcastRaw({ hex }) both applies the Transaction to the wollet right
//     after broadcast and records it in the own-tx ring so a stale scan does not
//     revert it; a tx spending none of the wallet's coins changes nothing.
//   - applyOwnTx logs failures cleanly instead of swallowing them silently.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import './regtest/sw-stubs.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const wasmBytes = await readFile(ROOT + 'pkg/lwk_wasm_bg.wasm');
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const OTHER_MNEMONIC = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong';
// Valid 114-byte Sequentia block header for the local Esplora mock.
const HEADER_HEX = '02000000' + '00'.repeat(110);

const revHex = (h) => h.match(/../g).reverse().join('');
const u64be = (n) => BigInt(n).toString(16).padStart(16, '0');

// Build a minimal explicit Elements transaction paying `amount` of `assetHex` to `spkHex`.
function makeFundingHex(assetHex, spkHex, amount, seedByte = '11') {
  const spkLen = (spkHex.length / 2).toString(16).padStart(2, '0');
  return '02000000' + '00' + '01' +
    seedByte.repeat(32) + '00000000' + '00' + 'ffffffff' +
    '02' +
    '01' + revHex(assetHex) + '01' + u64be(amount) + '00' + spkLen + spkHex +
    '01' + revHex(assetHex) + '01' + u64be(500) + '00' + '00' +
    '00000000';
}

// Local in-memory Esplora stub backing src/engine.js's EsploraClient.
const mockChain = {
  genesis: '',
  txByAddr: new Map(), // addr -> [{ txid, status }]
  rawById: new Map(),  // txid -> hex
  broadcasts: [],
  reset() {
    this.txByAddr.clear();
    this.rawById.clear();
    this.broadcasts.length = 0;
  },
  addTx(addr, txid, hex, status = { confirmed: false }) {
    this.rawById.set(txid, hex);
    if (!this.txByAddr.has(addr)) this.txByAddr.set(addr, []);
    this.txByAddr.get(addr).push({ txid, status });
  },
};

globalThis.fetch = async (url, opts) => {
  const u = typeof url === 'string' ? url : (url && url.url) || String(url);
  const method = (opts && opts.method) || (url && url.method) || 'GET';
  if (u.endsWith('.wasm')) {
    return new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } });
  }
  const respond = (body, status = 200) => {
    const r = new Response(body, { status });
    Object.defineProperty(r, 'url', { value: u });
    return r;
  };
  const p = u.replace(/^https?:\/\/[^/]+\/api/, '');
  if (method === 'POST' && p === '/tx') {
    const hex = (opts && opts.body) || (url && typeof url.text === 'function' ? await url.text() : '');
    const tx = new lwk.Transaction(String(hex).trim());
    const id = tx.txid().toString();
    mockChain.broadcasts.push({ txid: id, hex: String(hex).trim() });
    return respond(id, 200);
  }
  if (p === '/blocks/tip/hash') return respond('aa'.repeat(32));
  if (p === '/block-height/0') return respond(mockChain.genesis);
  if (p.startsWith('/block/') && p.endsWith('/header')) return respond(HEADER_HEX);
  if (u.includes('/feerates')) return respond(JSON.stringify({ bitcoin: 100000000 }));
  let m;
  if ((m = p.match(/^\/address\/([^/]+)\/txs$/))) {
    return respond(JSON.stringify(mockChain.txByAddr.get(decodeURIComponent(m[1])) || []));
  }
  if ((m = p.match(/^\/tx\/([0-9a-f]{64})\/raw$/))) {
    const hex = mockChain.rawById.get(m[1]);
    return hex ? respond(Buffer.from(hex, 'hex'), 200) : respond('not found', 404);
  }
  if ((m = p.match(/^\/tx\/([0-9a-f]{64})\/hex$/))) {
    const hex = mockChain.rawById.get(m[1]);
    return hex ? respond(hex, 200) : respond('not found', 404);
  }
  if ((m = p.match(/^\/tx\/([0-9a-f]{64})$/))) {
    const hex = mockChain.rawById.get(m[1]);
    return hex ? respond(JSON.stringify({ txid: m[1] }), 200) : respond('not found', 404);
  }
  return respond('not found', 404);
};

const lwk = await import('../pkg/lwk_wasm.js');
const A = await import('../src/assets.js');
const engine = await import('../src/engine.js');
await engine.ensureWasm();
await A.fetchFeeRates();
const net = engine.getNetwork();
const policy = engine.getPolicyHex();
mockChain.genesis = net.genesisBlockHash();

// External recipient address (a different wallet so change vs payment is clear).
const otherSigner = new lwk.Signer(new lwk.Mnemonic(OTHER_MNEMONIC), net);
const otherWollet = new lwk.Wollet(net, otherSigner.wpkhSlip77Descriptor());
const externalAddr = otherWollet.address(0).address().toUnconfidential().toString();

async function openFundedWallet(amount = 100_000_000n, seedByte = '11') {
  // Let any fire-and-forget background sync from a prior test finish before resetting.
  if (engine.isOpen()) { try { await engine.sync(); } catch {} }
  mockChain.reset();
  engine.closeWallet();
  await engine.openFromPhrase(MNEMONIC);
  const w = engine.getWollet();
  const addr0 = w.address(0).address().toUnconfidential();
  const spkHex = Buffer.from(addr0.scriptPubkey().bytes()).toString('hex');
  const fundHex = makeFundingHex(policy, spkHex, amount, seedByte);
  const fundTx = new lwk.Transaction(fundHex);
  const fundTxid = fundTx.txid().toString();
  mockChain.addTx(addr0.toString(), fundTxid, fundHex);
  await engine.syncFresh();
  assert.equal(engine.utxosSerialized().length, 1);
  assert.equal(engine.utxosSerialized()[0].txid, fundTxid);
  return { fundTxid, addr0: addr0.toString() };
}

test('kit rejects PSET in wollet.applyTransaction; extracted Transaction updates coin view immediately', async () => {
  const { fundTxid } = await openFundedWallet(100_000_000n, '12');
  const w = engine.getWollet();
  const s = engine.getSigner();
  const pset = net.txBuilder()
    .addExplicitRecipient(new lwk.Address(externalAddr), 25_000_000n, net.policyAsset())
    .feeRate(100)
    .finish(w);
  const finalized = w.finalize(s.sign(pset));

  // Old broken behavior: handing the PSET directly throws.
  assert.throws(() => w.applyTransaction(finalized), /expected instance of Transaction/);
  assert.ok(w.utxos().some((u) => u.outpoint().txid().toString() === fundTxid), 'spent coin still listed after PSET failure');

  // Fixed behavior: extracting the Transaction updates the coin view immediately.
  const tx = finalized.extractTx();
  w.applyTransaction(tx);
  const utxos = w.utxos().map((u) => u.outpoint().txid().toString());
  assert.ok(!utxos.includes(fundTxid), 'spent funding coin removed immediately before any scan');
  assert.ok(utxos.includes(tx.txid().toString()), 'change output visible immediately before any scan');
});

test('sendToAddress updates wallet coin view immediately before any scan (#254)', async () => {
  const { fundTxid } = await openFundedWallet(100_000_000n, '13');
  const beforeBal = engine.availableFor(policy);
  assert.equal(beforeBal, 100_000_000n);

  const { txid } = await engine.sendToAddress({
    chain: 'seq',
    asset: policy,
    amount: '20000000',
    address: externalAddr,
  });

  // Immediately after sendToAddress (no scan ran!): spent input gone, change present, balance reduced.
  const utxos = engine.utxosSerialized();
  assert.ok(!utxos.some((u) => u.txid === fundTxid), 'funding UTXO is spent immediately');
  assert.ok(utxos.some((u) => u.txid === txid), 'change UTXO is spendable immediately');
  assert.ok(engine.availableFor(policy) < beforeBal - 20_000_000n, 'balance reflects send + fee immediately');
  assert.equal(engine.hasSeqTx(txid), true, 'wallet holds its own broadcast immediately');
});

test('confirmSend updates wallet coin view immediately before any scan (#254)', async () => {
  const { fundTxid } = await openFundedWallet(100_000_000n, '14');
  // Prepare a send; mockChain does NOT receive the broadcast, so even when confirmSend kicks
  // off a background sync, the explorer still only knows fundTxid (lagging explorer).
  const prep = await engine.prepareSeqSend([{ addr: externalAddr, amtS: '0.3', asset: policy }], '', '');
  const { txid } = await engine.confirmSend(prep.id);

  // Immediately after confirmSend: spent coin gone, change present, balance down by >= 30M.
  const utxos = engine.utxosSerialized();
  assert.ok(!utxos.some((u) => u.txid === fundTxid), 'funding UTXO is spent immediately');
  assert.ok(utxos.some((u) => u.txid === txid), 'change UTXO is visible immediately');
  assert.ok(engine.availableFor(policy) < 70_000_000n, 'balance reduced immediately');
});

test('speedUp on Sequentia updates wallet coin view immediately before any scan (#254)', async () => {
  const { fundTxid } = await openFundedWallet(100_000_000n, '18');
  const { txid: parentTxid } = await engine.sendToAddress({
    chain: 'seq',
    asset: policy,
    amount: '20000000',
    address: externalAddr,
  });
  const beforeChild = engine.availableFor(policy);
  const { child } = await engine.speedUp({ chain: 'seq', txid: parentTxid });

  // Immediately after speedUp: parent's change coin is spent, child's output is visible.
  const utxos = engine.utxosSerialized();
  assert.ok(!utxos.some((u) => u.txid === fundTxid), 'original funding coin stays spent');
  assert.ok(!utxos.some((u) => u.txid === parentTxid), 'parent change coin spent immediately by speed-up child');
  assert.ok(utxos.some((u) => u.txid === child), 'speed-up child output visible immediately');
  assert.ok(engine.availableFor(policy) < beforeChild, 'balance reduced by child fee immediately');
});

test('beaten own send is not re-applied over a conflicting tx returned by sync (#257)', async () => {
  const { fundTxid, addr0 } = await openFundedWallet(100_000_000n, '19');
  // Build two conflicting sends spending the SAME funding coin: sendA (broadcast by this wallet)
  // and rivalTx (another device spending the same coin with a different amount).
  const w = engine.getWollet();
  const s = engine.getSigner();
  const rivalPset = net.txBuilder()
    .addExplicitRecipient(new lwk.Address(externalAddr), 40_000_000n, net.policyAsset())
    .feeRate(200)
    .finish(w);
  const rivalTx = w.finalize(s.sign(rivalPset)).extractTx();
  const rivalId = rivalTx.txid().toString();
  const rivalHex = rivalTx.toString();

  // This wallet broadcasts its own send (20M to externalAddr).
  const { txid: ownId } = await engine.sendToAddress({
    chain: 'seq',
    asset: policy,
    amount: '20000000',
    address: externalAddr,
  });
  assert.notEqual(ownId, rivalId);

  // Explorer returns rivalTx spending fundTxid instead of ownId.
  mockChain.addTx(addr0, rivalId, rivalHex);
  await engine.syncFresh();

  // Wallet must hold ONLY rivalTx's change (~60M), never double-counting ownId's change (~80M -> ~140M).
  const utxos = engine.utxosSerialized();
  assert.ok(utxos.some((u) => u.txid === rivalId), 'rival change is held');
  assert.ok(!utxos.some((u) => u.txid === ownId), 'beaten own send is NOT re-applied over rival');
  assert.ok(engine.availableFor(policy) < 60_000_000n, 'balance does not double-count beaten send');

  // Now rivalTx leaves the mempool (404 on /tx/<rivalId> and absent from /address/<addr>/txs):
  // fullScan returns no update (SWK #119), so the gone-spender guard rebuilds from empty and
  // re-applies ownId cleanly!
  mockChain.rawById.delete(rivalId);
  mockChain.txByAddr.set(addr0, (mockChain.txByAddr.get(addr0) || []).filter((t) => t.txid !== rivalId));
  await engine.syncFresh();
  const afterGone = engine.utxosSerialized();
  assert.ok(!afterGone.some((u) => u.txid === rivalId), 'gone rival cleared by rebuildFromEmpty');
  assert.ok(afterGone.some((u) => u.txid === ownId), 'own send re-applied once rival is gone');
  assert.ok(engine.availableFor(policy) > 79_000_000n && engine.availableFor(policy) < 80_000_000n, 'balance reflects own send (~80M)');
});

test('broadcastRaw with raw hex applies to wollet immediately and survives a stale scan (#256)', async () => {
  const { fundTxid } = await openFundedWallet(100_000_000n, '15');
  const w = engine.getWollet();
  const s = engine.getSigner();
  const pset = net.txBuilder()
    .addExplicitRecipient(new lwk.Address(externalAddr), 15_000_000n, net.policyAsset())
    .feeRate(100)
    .finish(w);
  const rawHex = w.finalize(s.sign(pset)).extractTx().toString();

  const { txid } = await engine.broadcastRaw({ hex: rawHex });

  // Immediately before any scan: spent input removed, change present.
  let utxos = engine.utxosSerialized();
  assert.ok(!utxos.some((u) => u.txid === fundTxid), 'funding UTXO is spent immediately after broadcastRaw(hex)');
  assert.ok(utxos.some((u) => u.txid === txid), 'change UTXO is visible immediately after broadcastRaw(hex)');
  assert.ok(engine.availableFor(policy) < 85_000_000n, 'balance reflects raw hex send immediately');

  // Now simulate a stale scan: add a new unrelated funding tx so fullScan returns a real Update
  // that predates our raw-hex broadcast (mockChain still does not return txid).
  const addr1 = w.address(1).address().toUnconfidential();
  const spk1 = Buffer.from(addr1.scriptPubkey().bytes()).toString('hex');
  const extraHex = makeFundingHex(policy, spk1, 5_000_000n, '16');
  const extraTxid = new lwk.Transaction(extraHex).txid().toString();
  mockChain.addTx(addr1.toString(), extraTxid, extraHex);
  await engine.sync();

  // Because broadcastRaw(hex) recorded the tx in the own-tx ring, reapplyOwnTxs re-applies it.
  utxos = engine.utxosSerialized();
  assert.ok(!utxos.some((u) => u.txid === fundTxid), 'funding UTXO stays spent after stale scan');
  assert.ok(utxos.some((u) => u.txid === txid), 'raw-hex broadcast change survives stale scan');
  assert.ok(utxos.some((u) => u.txid === extraTxid), 'newly scanned coin also present');
});

test('broadcastRaw with raw hex spending none of this wallet\'s coins changes nothing (#256)', async () => {
  const { fundTxid } = await openFundedWallet(100_000_000n, '17');
  const otherSpk = Buffer.from(otherWollet.address(1).address().toUnconfidential().scriptPubkey().bytes()).toString('hex');
  const unrelatedHex = makeFundingHex(policy, otherSpk, 10_000_000n, '99');

  const { txid } = await engine.broadcastRaw({ hex: unrelatedHex });
  assert.equal(engine.hasSeqTx(txid), false, 'unrelated tx is not counted in wallet history');
  assert.equal(engine.utxosSerialized().length, 1);
  assert.equal(engine.utxosSerialized()[0].txid, fundTxid);
  assert.equal(engine.availableFor(policy), 100_000_000n);
});

test('applyOwnTx extracts PSETs and logs failures cleanly instead of swallowing them (#254)', async () => {
  const { applyOwnTx } = await import('../src/replay-guard.js');
  const warnings = [];
  const fakeTx = { kind: 'tx' };
  const fakePset = { extractTx: () => fakeTx };
  const seen = [];
  const goodWollet = { applyTransaction: (t) => seen.push(t) };

  assert.equal(applyOwnTx(goodWollet, fakePset, 'test-pset', (...a) => warnings.push(a.join(' '))), true);
  assert.deepEqual(seen, [fakeTx]);
  assert.equal(warnings.length, 0);

  const badWollet = { applyTransaction: () => { throw new Error('boom'); } };
  assert.equal(applyOwnTx(badWollet, fakeTx, 'test-fail', (...a) => warnings.push(a.join(' '))), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /applyTransaction failed \(test-fail\):.*boom/);
});

test('every send/broadcast path in src/ extracts Transaction and never swallows applyTransaction errors (#254)', () => {
  const engineSrc = readFileSync(new URL('../src/engine.js', import.meta.url), 'utf8');
  const dexSrc = readFileSync(new URL('../src/dex.js', import.meta.url), 'utf8');

  // No direct applyTransaction(finalized) or empty catch around applyTransaction anywhere in engine.js / dex.js.
  assert.doesNotMatch(engineSrc, /applyTransaction\s*\(\s*finalized\s*\)/);
  assert.doesNotMatch(dexSrc, /applyTransaction\s*\(\s*finalized\s*\)/);
  assert.doesNotMatch(engineSrc, /applyTransaction[\s\S]{0,60}catch\s*\{\s*\}/);
  assert.doesNotMatch(dexSrc, /applyTransaction[\s\S]{0,60}catch\s*\{\s*\}/);

  // All expected call sites route through applyOwnTx on extracted transactions.
  for (const label of [
    'confirmSend', 'sendToAddress', 'sweepCredit(credit)', 'sweepCredit',
    'speedUpSeq', 'broadcastRaw(pset)', 'broadcastRaw(hex)',
  ]) {
    assert.ok(engineSrc.includes(`'${label}'`), `engine.js has applyOwnTx site: ${label}`);
  }
  assert.ok(dexSrc.includes("'dex.liftSameChain'"), 'dex.js has applyOwnTx site: dex.liftSameChain');
});
