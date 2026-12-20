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

// Minimal in-memory IndexedDB stub matching src/engine.js's scan cache calls.
const idbMap = new Map();
const idbWrites = [];
let onIdbPut = null;
globalThis.indexedDB = {
  open() {
    const req = {};
    const db = {
      createObjectStore() {},
      transaction() {
        return {
          objectStore() {
            return {
              get(k) {
                const q = {};
                queueMicrotask(() => { q.result = idbMap.get(k); q.onsuccess && q.onsuccess(); });
                return q;
              },
              put(v, k) {
                const q = {};
                queueMicrotask(async () => {
                  idbMap.set(k, v);
                  idbWrites.push({ key: k, val: v });
                  if (onIdbPut) await onIdbPut(k, v);
                  q.onsuccess && q.onsuccess();
                });
                return q;
              },
            };
          },
        };
      },
    };
    queueMicrotask(() => {
      req.result = db;
      req.onsuccess && req.onsuccess();
    });
    return req;
  },
};

// Local in-memory Esplora stub backing src/engine.js's EsploraClient.
const mockChain = {
  genesis: '',
  txByAddr: new Map(), // addr -> [{ txid, status }]
  rawById: new Map(),  // txid -> hex
  txJsonById: new Map(), // txid -> Esplora tx JSON override
  broadcasts: [],
  onFetch: null,
  extraFetch: null,
  reset() {
    this.txByAddr.clear();
    this.rawById.clear();
    this.txJsonById.clear();
    this.broadcasts.length = 0;
    this.onFetch = null;
    this.extraFetch = null;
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
  if (mockChain.onFetch) await mockChain.onFetch(p, method, u);
  if (mockChain.extraFetch) {
    const custom = await mockChain.extraFetch(u, opts, respond);
    if (custom) return custom;
  }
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
    if (mockChain.txJsonById.has(m[1])) return respond(JSON.stringify(mockChain.txJsonById.get(m[1])), 200);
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
  idbMap.clear();
  idbWrites.length = 0;
  onIdbPut = null;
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
  await engine.withWollet(() => {}); // let any background cache refresh from earlier sync settle
  const beforeWollet = engine.getWollet();
  const beforeRebuilds = engine.getRebuildCount();
  const cacheKey = 'upd:' + beforeWollet.descriptor().toString();
  idbWrites.length = 0;
  mockChain.rawById.delete(rivalId);
  mockChain.txByAddr.set(addr0, (mockChain.txByAddr.get(addr0) || []).filter((t) => t.txid !== rivalId));
  const client = engine.getClient();
  const origFullScan = client.fullScan.bind(client);
  let fullScanCalls = 0;
  client.fullScan = (wArg) => { fullScanCalls++; return fullScanCalls === 1 ? null : origFullScan(wArg); };
  try {
    await engine.syncFresh();
    // Flush any fire-and-forget refreshScanCacheBase() that might have queued onto withWollet.
    await new Promise((r) => setTimeout(r, 20));
    await engine.withWollet(() => {});
  } finally {
    delete client.fullScan;
  }
  assert.notEqual(engine.getWollet(), beforeWollet, 'rebuildFromEmpty swapped in a fresh Wollet instance');
  assert.equal(engine.getRebuildCount(), beforeRebuilds + 1, 'rebuildFromEmpty count incremented');
  assert.equal(fullScanCalls, 2, 'exactly 2 fullScan calls: initial no-update scan + rebuildFromEmpty (no redundant refreshScanCacheBase scan)');
  assert.ok(idbWrites.some((w) => w.key === cacheKey && typeof w.val === 'string' && w.val.length > 0),
    'rebuildFromEmpty saved the from-empty Update directly as the scan-cache base');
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

test('broadcastRaw with foreign hex (even paying this wallet) returns txid, leaves balance untouched, and cannot flood _ownTxRing', async () => {
  const { fundTxid, addr0 } = await openFundedWallet(100_000_000n, '17');
  // 1) Make one real own send so _ownTxRing holds 1 real entry.
  const { txid: realOwnTxid } = await engine.sendToAddress({
    chain: 'seq',
    asset: policy,
    amount: '15000000',
    address: externalAddr,
  });
  const balAfterOwn = engine.availableFor(policy);
  assert.equal(engine.ownTxRingSize(), 1);

  // 2) Broadcast 40 foreign transactions (> ring capacity 32), including ones paying THIS wallet's address!
  const ownSpk = Buffer.from(engine.getWollet().address(1).address().toUnconfidential().scriptPubkey().bytes()).toString('hex');
  const otherSpk = Buffer.from(otherWollet.address(1).address().toUnconfidential().scriptPubkey().bytes()).toString('hex');
  for (let i = 0; i < 40; i++) {
    const seed = (0x40 + i).toString(16).padStart(2, '0');
    const spk = i % 2 === 0 ? ownSpk : otherSpk;
    const foreignHex = makeFundingHex(policy, spk, 10_000_000n + BigInt(i), seed);
    const expectedTxid = new lwk.Transaction(foreignHex).txid().toString();
    const { txid } = await engine.broadcastRaw({ hex: foreignHex });
    assert.equal(txid, expectedTxid, 'foreign broadcast still returns valid txid');
    assert.equal(engine.hasSeqTx(txid), false, 'foreign tx is never injected into wallet history');
  }

  // Balance, UTXOs, and ring size are completely untouched (no phantom incoming funds, no ring flooding).
  assert.equal(engine.ownTxRingSize(), 1, 'foreign broadcasts occupy zero slots in _ownTxRing');
  assert.equal(engine.availableFor(policy), balAfterOwn, 'foreign broadcasts cannot inject phantom balance');

  // 3) Trigger a stale scan (explorer adds an unrelated funding tx and still does not know realOwnTxid):
  //    realOwnTxid MUST STILL be in _ownTxRing and survive the stale scan!
  const addr2 = engine.getWollet().address(2).address().toUnconfidential();
  const spk2 = Buffer.from(addr2.scriptPubkey().bytes()).toString('hex');
  const extraHex = makeFundingHex(policy, spk2, 5_000_000n, '2a');
  const extraTxid = new lwk.Transaction(extraHex).txid().toString();
  mockChain.addTx(addr2.toString(), extraTxid, extraHex);
  await engine.sync();

  const utxos = engine.utxosSerialized();
  assert.ok(!utxos.some((u) => u.txid === fundTxid), 'original spent coin stays spent (real own send was not evicted)');
  assert.ok(utxos.some((u) => u.txid === realOwnTxid), 'real own send survived stale scan after 40 foreign broadcasts');
  assert.ok(utxos.some((u) => u.txid === extraTxid));
});

// Simulate an explorer scan that leaves a removed unconfirmed spender held.
function staleNextScan() {
  const client = engine.getClient();
  client.fullScan = (w) => {
    delete client.fullScan;
    return null;
  };
}

// Helper to set up a gone-spender state ready to trigger rebuildFromEmpty on the next syncFresh().
async function setupGoneSpenderState(seedByte) {
  const { addr0 } = await openFundedWallet(100_000_000n, seedByte);
  const w = engine.getWollet();
  const s = engine.getSigner();
  const rivalPset = net.txBuilder()
    .addExplicitRecipient(new lwk.Address(externalAddr), 40_000_000n, net.policyAsset())
    .feeRate(200)
    .finish(w);
  const rivalTx = w.finalize(s.sign(rivalPset)).extractTx();
  const rivalId = rivalTx.txid().toString();
  const rivalHex = rivalTx.toString();

  await engine.sendToAddress({
    chain: 'seq', asset: policy, amount: '20000000', address: externalAddr,
  });
  mockChain.addTx(addr0, rivalId, rivalHex);
  await engine.syncFresh();
  // Remove rival from explorer so the next sync triggers gone-spender -> rebuildFromEmpty.
  mockChain.rawById.delete(rivalId);
  mockChain.txByAddr.set(addr0, (mockChain.txByAddr.get(addr0) || []).filter((t) => t.txid !== rivalId));
  staleNextScan();
  return { addr0, rivalId };
}

test('wallet close during in-flight rebuildFromEmpty discards old wollet and keeps wallet locked', async () => {
  const { addr0, rivalId } = await setupGoneSpenderState('2b');
  const rebuildsBefore = engine.getRebuildCount();
  let sawGone404 = false;
  let paused = false;
  let releaseRebuild;
  let rebuildEntered;
  const enteredPromise = new Promise((r) => { rebuildEntered = r; });
  const gatePromise = new Promise((r) => { releaseRebuild = r; });

  mockChain.onFetch = async (p) => {
    if (p === '/tx/' + rivalId) { sawGone404 = true; return; }
    if (sawGone404 && !paused && p === `/address/${addr0}/txs`) {
      paused = true;
      rebuildEntered();
      await gatePromise;
    }
  };

  const syncPromise = engine.syncFresh();
  await enteredPromise;

  // Lock/close wallet while rebuildFromEmpty is awaiting fullScan!
  const writesBeforeClose = idbWrites.length;
  engine.closeWallet();
  assert.equal(engine.isOpen(), false);
  assert.equal(engine.getWollet(), null);

  // Let rebuildFromEmpty's fullScan finish.
  releaseRebuild();
  await syncPromise;

  // Wallet MUST remain locked, old wollet discarded, rebuild count unchanged, no post-close IDB write.
  assert.equal(engine.isOpen(), false, 'locked wallet stays locked after in-flight rebuild completes');
  assert.equal(engine.getWollet(), null, 'discarded wollet never written back after closeWallet');
  assert.equal(engine.getRebuildCount(), rebuildsBefore, 'aborted rebuild does not increment rebuild count');
  assert.equal(idbWrites.length, writesBeforeClose, 'aborted rebuild touches no IndexedDB entry');
});

test('wallet switch during in-flight rebuildFromEmpty preserves new wallet identity and cache', async () => {
  const { addr0, rivalId } = await setupGoneSpenderState('2c');
  const oldDesc = engine.getWollet().descriptor().toString();
  const rebuildsBefore = engine.getRebuildCount();
  let sawGone404 = false;
  let paused = false;
  let releaseRebuild;
  let rebuildEntered;
  const enteredPromise = new Promise((r) => { rebuildEntered = r; });
  const gatePromise = new Promise((r) => { releaseRebuild = r; });

  mockChain.onFetch = async (p) => {
    if (p === '/tx/' + rivalId) { sawGone404 = true; return; }
    if (sawGone404 && !paused && p === `/address/${addr0}/txs`) {
      paused = true;
      rebuildEntered();
      await gatePromise;
    }
  };

  const syncPromise = engine.syncFresh();
  await enteredPromise;

  // Switch to OTHER_MNEMONIC while rebuildFromEmpty for MNEMONIC is still in flight!
  const otherDesc = otherWollet.descriptor().toString();
  const otherCacheKey = 'upd:' + otherDesc;
  idbMap.set(otherCacheKey, 'sentinel-new-wallet-cache');
  await engine.openFromPhrase(OTHER_MNEMONIC);
  const newWollet = engine.getWollet();
  assert.equal(newWollet.descriptor().toString(), otherDesc);
  assert.notEqual(otherDesc, oldDesc);

  // Release the old wallet's in-flight rebuildFromEmpty.
  releaseRebuild();
  await syncPromise;

  // New wallet's wollet instance, identity, and IndexedDB cache entry must be completely untouched.
  assert.equal(engine.getWollet(), newWollet, 'new wallet wollet instance not clobbered by old rebuild');
  assert.equal(engine.getWollet().descriptor().toString(), otherDesc, 'new wallet descriptor preserved');
  assert.equal(idbMap.get(otherCacheKey), 'sentinel-new-wallet-cache', 'new wallet scan cache untouched');
  assert.equal(engine.getRebuildCount(), rebuildsBefore, 'aborted rebuild does not increment rebuild count');
});

test('holdOwnTx respects wallet generation so a mid-broadcast switch cannot pollute the new wallet ring', async () => {
  await openFundedWallet(100_000_000n, '2d');
  const w = engine.getWollet();
  const s = engine.getSigner();
  const pset = net.txBuilder()
    .addExplicitRecipient(new lwk.Address(externalAddr), 10_000_000n, net.policyAsset())
    .feeRate(100)
    .finish(w);
  const tx = w.finalize(s.sign(pset)).extractTx();
  const oldGen = engine.getWalletGen();

  // Switch wallet mid-broadcast (like contracts.signShown capturing gen before await broadcast).
  await engine.openFromPhrase(OTHER_MNEMONIC);
  assert.notEqual(engine.getWalletGen(), oldGen);
  assert.equal(engine.ownTxRingSize(), 0);

  const ok = engine.holdOwnTx(tx, 'contracts.signShown', oldGen);
  assert.equal(ok, false, 'stale-generation holdOwnTx refused');
  assert.equal(engine.ownTxRingSize(), 0, 'new wallet own-tx ring stays clean');

  // Post-broadcast extract failure logs cleanly and returns false without throwing.
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const bad = { extractTx() { throw new Error('corrupt pset'); } };
    assert.equal(engine.holdOwnTx(bad, 'confirmSend', engine.getWalletGen()), false);
  } finally {
    console.warn = origWarn;
  }
  assert.ok(warns.some((m) => /ownTx extract failed \(confirmSend\).*corrupt pset/.test(m)));
});

test('stale wollet after rebuildFromEmpty: dex/market live covenant hooks apply to the rebuilt wollet', async () => {
  const { fundTxid, addr0 } = await openFundedWallet(100_000_000n, '2e');
  const dex = await import('../src/dex.js');
  const staleWollet = engine.getWollet();

  // Create live covenant hooks BEFORE a rebuildFromEmpty swaps engine's wollet!
  const hooks = dex.makeLiveCovenantHooks({
    receiveAddress: () => addr0,
    fee: { asset: policy, atoms: '500' },
    where: 'dex.covenantFill',
  });

  // Trigger a genuine rebuildFromEmpty by introducing and removing a rival spender.
  const s = engine.getSigner();
  const rivalPset = net.txBuilder()
    .addExplicitRecipient(new lwk.Address(externalAddr), 40_000_000n, net.policyAsset())
    .feeRate(200)
    .finish(staleWollet);
  const rivalTx = staleWollet.finalize(s.sign(rivalPset)).extractTx();
  const rivalId = rivalTx.txid().toString();
  await engine.sendToAddress({ chain: 'seq', asset: policy, amount: '10000000', address: externalAddr });
  mockChain.addTx(addr0, rivalId, rivalTx.toString());
  await engine.syncFresh();
  mockChain.rawById.delete(rivalId);
  mockChain.txByAddr.set(addr0, (mockChain.txByAddr.get(addr0) || []).filter((t) => t.txid !== rivalId));
  staleNextScan();
  await engine.syncFresh();

  const liveWollet = engine.getWollet();
  assert.notEqual(liveWollet, staleWollet, 'rebuildFromEmpty replaced the Wollet instance');

  // Build a spend on the LIVE wollet (spending the change coin from the earlier send) and
  // broadcast it through the hooks created BEFORE the rebuild.
  const spendPset = net.txBuilder()
    .addExplicitRecipient(new lwk.Address(externalAddr), 5_000_000n, net.policyAsset())
    .feeRate(100)
    .finish(liveWollet);
  const spendTx = liveWollet.finalize(s.sign(spendPset)).extractTx();
  const spendTxid = spendTx.txid().toString();

  const broadcastTxid = await hooks.broadcast(spendTx.toString());
  assert.equal(broadcastTxid, spendTxid);

  // Applied to LIVE wollet immediately (and NOT stuck on staleWollet).
  assert.equal(engine.hasSeqTx(spendTxid), true, 'live wollet immediately holds covenant broadcast');
  assert.ok(engine.utxosSerialized().some((u) => u.txid === spendTxid), 'live wollet sees covenant change UTXO');
  assert.ok(!engine.utxosSerialized().some((u) => u.txid === fundTxid));
});

test('credit-wollet sweep replay survives a stale credit scan', async () => {
  await openFundedWallet(100_000_000n, '2f');
  engine.watchCredits(true);
  const cw = engine.creditWollet();
  assert.ok(cw);
  const creditAddr0 = cw.address(0).address().toUnconfidential();
  const creditSpk0 = Buffer.from(creditAddr0.scriptPubkey().bytes()).toString('hex');
  const creditFundHex = makeFundingHex(policy, creditSpk0, 50_000_000n, '3a');
  const creditFundTxid = new lwk.Transaction(creditFundHex).txid().toString();
  mockChain.addTx(creditAddr0.toString(), creditFundTxid, creditFundHex);

  await engine.syncFresh();
  assert.ok(cw.utxos().some((u) => u.outpoint().txid().toString() === creditFundTxid), 'credit wollet holds funded credit coin');

  // Sweep the credit to the main wallet.
  const { txid: sweepTxid } = await engine.sweepCredit(policy, '40000000');
  assert.ok(!cw.utxos().some((u) => u.outpoint().txid().toString() === creditFundTxid), 'swept credit coin removed immediately');

  // Simulate a stale credit scan: explorer returns a second unrelated credit coin at index 1
  // so fullScan(cw) produces a real Update `cu`, while STILL not knowing about sweepTxid.
  const creditAddr1 = cw.address(1).address().toUnconfidential();
  const creditSpk1 = Buffer.from(creditAddr1.scriptPubkey().bytes()).toString('hex');
  const extraCreditHex = makeFundingHex(policy, creditSpk1, 5_000_000n, '3b');
  const extraCreditTxid = new lwk.Transaction(extraCreditHex).txid().toString();
  mockChain.addTx(creditAddr1.toString(), extraCreditTxid, extraCreditHex);

  await engine.syncFresh();

  // Because sync() replays _ownTxRing onto cw after cw.applyUpdate(cu), creditFundTxid stays spent!
  const cwUtxoIds = cw.utxos().map((u) => u.outpoint().txid().toString());
  assert.ok(!cwUtxoIds.includes(creditFundTxid), 'swept credit coin stays spent across stale credit scan');
  assert.ok(cwUtxoIds.includes(extraCreditTxid), 'newly scanned credit coin is visible');
  assert.ok(cwUtxoIds.includes(sweepTxid), 'sweep change coin stays held on credit wollet');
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

test('every send/broadcast path in src/ extracts Transaction safely, logs errors, and avoids stale wollet captures', () => {
  const engineSrc = readFileSync(new URL('../src/engine.js', import.meta.url), 'utf8');
  const dexSrc = readFileSync(new URL('../src/dex.js', import.meta.url), 'utf8');
  const marketSrc = readFileSync(new URL('../src/market.js', import.meta.url), 'utf8');

  // No direct applyTransaction(finalized), empty catch around applyTransaction or reapplyOwnTxs.
  assert.doesNotMatch(engineSrc, /applyTransaction\s*\(\s*finalized\s*\)/);
  assert.doesNotMatch(dexSrc, /applyTransaction\s*\(\s*finalized\s*\)/);
  assert.doesNotMatch(engineSrc, /applyTransaction[\s\S]{0,60}catch\s*\{\s*\}/);
  assert.doesNotMatch(dexSrc, /applyTransaction[\s\S]{0,60}catch\s*\{\s*\}/);
  assert.doesNotMatch(engineSrc, /reapplyOwnTxs\([^)]*\)[\s;]*\}\s*catch\s*\{\s*\}/);

  // Neither dex.js nor market.js passes a static `wollet: engine.getWollet()` into covenant hooks.
  assert.doesNotMatch(dexSrc, /\bwollet\s*:\s*engine\.getWollet\(\)/);
  assert.doesNotMatch(marketSrc, /\bwollet\s*:\s*engine\.getWollet\(\)/);

  // All expected call sites route through applyOwnTx/holdOwnTx on extracted transactions.
  for (const label of [
    'confirmSend', 'sendToAddress', 'sweepCredit(credit)', 'sweepCredit',
    'speedUpSeq', 'broadcastRaw(pset)', 'broadcastRaw(hex)',
  ]) {
    assert.ok(engineSrc.includes(`'${label}'`), `engine.js has apply/hold site: ${label}`);
  }
  assert.ok(dexSrc.includes("'dex.liftSameChain'"), 'dex.js has holdOwnTx site: dex.liftSameChain');
});

test('prepareCovenantFill captures wallet generation before rawAddress/explicitize and aborts exec before any sendToAddress on wallet switch', async () => {
  await openFundedWallet(100_000_000n, '4a');
  const dex = await import('../src/dex.js');
  const { planPlaceOrder, buildCovenantTerms } = await import('../vendor/covenant-order.js');

  // Move 80M of Wallet 1's balance to a blinded output so prepareCovenantFill plans an
  // automatic explicitizing self-transfer (explicitize.length > 0) for a 30M fill.
  const blindedAddr = engine.currentAddress(true).address;
  await engine.sendToAddress({ chain: 'seq', asset: policy, amount: '80000000', address: blindedAddr });

  const assetADisplay = 'aa'.repeat(32); // palindrome: display == internal order
  const covTxid = '55'.repeat(32);
  const plan = planPlaceOrder({
    assetA: assetADisplay,
    assetB: revHex(policy),
    sellAtoms: 10_000n,
    rateNum: 3_000n,
    rateDen: 1n,
    minLot: 1_000n,
    expiryLocktime: 500_000_000,
    makerProg: '22'.repeat(32),
    makerX: '33'.repeat(32),
  });
  const covenant = buildCovenantTerms(plan.order, covTxid, 0, plan.tap);
  const hexToB64 = (h) => Buffer.from(h, 'hex').toString('base64');
  const relayCovenant = {
    ...covenant,
    maker_prog: hexToB64(covenant.maker_prog),
    maker_x: hexToB64(covenant.maker_x),
    internal_key: hexToB64(covenant.internal_key),
    merkle_path: covenant.merkle_path.map(hexToB64),
  };
  const offer = {
    offer_id: 'cov-offer-switch-test',
    pair: assetADisplay + '/' + policy,
    offer_asset: assetADisplay,
    want_asset: policy,
    base_amount: '10000',
    offer_amount: '10000',
    want_amount: '30000000',
    covenant: relayCovenant,
  };
  mockChain.txJsonById.set(covTxid, {
    txid: covTxid,
    vout: [{ value: 10000, asset: assetADisplay, scriptpubkey: plan.spkHex }],
  });
  mockChain.extraFetch = async (u, _opts, respond) => {
    if (u.includes('/orderbook')) return respond(JSON.stringify({ offers: [offer] }), 200);
    return null;
  };

  const prep = await dex.prepareOnchainFill({
    mount: 'chain',
    base: assetADisplay,
    quote: policy,
    offerId: offer.offer_id,
    takeBase: '10000',
  });
  assert.match(prep.display.detail, /automatic self-transfer/, 'explicitize step was planned for blinded funds');

  // Switch to OTHER_MNEMONIC and fund it so sendToAddress WOULD succeed if unguarded!
  await engine.openFromPhrase(OTHER_MNEMONIC);
  const w2 = engine.getWollet();
  const w2Addr0 = w2.address(0).address().toUnconfidential();
  const w2Spk = Buffer.from(w2Addr0.scriptPubkey().bytes()).toString('hex');
  const w2FundHex = makeFundingHex(policy, w2Spk, 100_000_000n, '4b');
  const w2FundTxid = new lwk.Transaction(w2FundHex).txid().toString();
  mockChain.addTx(w2Addr0.toString(), w2FundTxid, w2FundHex);
  await engine.syncFresh();
  const broadcastsBefore = mockChain.broadcasts.length;

  await assert.rejects(
    () => prep.exec(),
    /Wallet changed while approval was pending/,
    'exec throws immediately on wallet switch',
  );
  assert.equal(mockChain.broadcasts.length, broadcastsBefore, 'no sendToAddress broadcast ran after wallet switch');
});

test('stale afterScan aborts cleanly on wallet switch during readForGoneSpender without checking new wallet', async () => {
  const { createSyncGuard } = await import('../src/replay-guard.js');
  const idOf = (t) => t.padEnd(64, '0');
  const coinA = `${idOf('d1')}:0`;
  const coinB = `${idOf('d2')}:0`;
  const ownA = idOf('e1'), goneA = idOf('f1'), spenderB = idOf('f2');
  const makeTxHex = (txid) => {
    const spk = '0014' + '22'.repeat(20);
    return '02000000' + '00' + '01' + revHex(txid) + '00000000' + '00' + 'ffffffff'
      + '01' + '01' + revHex(policy) + '01' + u64be(1000n) + '00' + '16' + spk + '00000000';
  };
  const held = (id, coin) => ({
    txid: () => ({ toString: () => id }),
    height: () => null,
    inputs: () => {
      const [tid, v] = coin.split(':');
      return [{ get: () => ({ outpoint: () => ({ txid: () => ({ toString: () => tid }), vout: () => Number(v) }) }) }];
    },
  });
  const walletA = {
    transactions: () => [held(goneA, coinA)],
    utxos: () => [],
  };
  let walletBReads = 0;
  const walletB = {
    transactions: () => { walletBReads++; return [held(spenderB, coinB)]; },
    utxos: () => {
      walletBReads++;
      const [tid, v] = coinB.split(':');
      return [{ outpoint: () => ({ txid: () => ({ toString: () => tid }), vout: () => Number(v) }) }];
    },
  };

  let currentGen = 1;
  let activeWollet = walletA;
  let rebuildCalls = 0;
  const guard = createSyncGuard({
    getWollet: () => activeWollet,
    getWalletGen: () => currentGen,
    ring: [{ hex: makeTxHex(idOf('d1')), at: Date.now() }],
    toTx: () => ({ txid: () => ({ toString: () => ownA }) }),
    esploraUrl: 'https://esplora.test/api',
    fetchImpl: async () => {
      // Wallet switches to walletB (which has a double-counted coin) while awaiting explorer 404!
      currentGen = 2;
      activeWollet = walletB;
      return { status: 404 };
    },
    rebuildFromEmpty: async () => { rebuildCalls++; return true; },
    warn: () => {},
  });

  await guard.afterScan(false, 1);
  assert.equal(rebuildCalls, 0, 'stale afterScan never runs rebuildFromEmpty after wallet switch');
  assert.equal(walletBReads, 0, 'stale afterScan never runs checkDoubleCount against the newly opened wallet');
  assert.deepEqual(guard.goneRead(), []);
  assert.deepEqual(guard.rebuiltFor(), []);
});

test('rebuildFromEmpty aborts before second idbPut if wallet switches mid-persist', async () => {
  await setupGoneSpenderState('4c');
  const oldCacheKey = 'upd:' + engine.getWollet().descriptor().toString();
  const rebuildsBefore = engine.getRebuildCount();
  let switched = false;
  onIdbPut = async (k) => {
    if (!switched && k === oldCacheKey) {
      switched = true;
      engine.closeWallet();
    }
  };
  idbWrites.length = 0;
  await engine.syncFresh();
  assert.equal(switched, true, 'wallet closed right during first idbPut');
  assert.equal(engine.isOpen(), false, 'wallet stayed closed');
  assert.equal(engine.getRebuildCount(), rebuildsBefore, 'aborted rebuild did not increment rebuild count');
  assert.equal(
    idbWrites.some((w) => w.key === oldCacheKey + ':at'),
    false,
    'second idbPut (:at) was skipped after wallet generation changed',
  );
});

test('wallet switch while withWollet is busy aborts queued sendToAddress and makeLiveCovenantHooks before signing or broadcasting', async () => {
  const { addr0 } = await openFundedWallet(100_000_000n, '4d');
  const dex = await import('../src/dex.js');
  const { planPlaceOrder, buildCovenantTerms } = await import('../vendor/covenant-order.js');

  // Move 80M of Wallet 1's balance to a blinded output so prepareCovenantFill plans an
  // automatic explicitizing self-transfer via engine.sendToAddress.
  const blindedAddr = engine.currentAddress(true).address;
  await engine.sendToAddress({ chain: 'seq', asset: policy, amount: '80000000', address: blindedAddr });

  const assetADisplay = 'aa'.repeat(32);
  const covTxid = '56'.repeat(32);
  const plan = planPlaceOrder({
    assetA: assetADisplay,
    assetB: revHex(policy),
    sellAtoms: 10_000n,
    rateNum: 3_000n,
    rateDen: 1n,
    minLot: 1_000n,
    expiryLocktime: 500_000_000,
    makerProg: '22'.repeat(32),
    makerX: '33'.repeat(32),
  });
  const covenant = buildCovenantTerms(plan.order, covTxid, 0, plan.tap);
  const hexToB64 = (h) => Buffer.from(h, 'hex').toString('base64');
  const relayCovenant = {
    ...covenant,
    maker_prog: hexToB64(covenant.maker_prog),
    maker_x: hexToB64(covenant.maker_x),
    internal_key: hexToB64(covenant.internal_key),
    merkle_path: covenant.merkle_path.map(hexToB64),
  };
  const offer = {
    offer_id: 'cov-offer-queued-switch',
    pair: assetADisplay + '/' + policy,
    offer_asset: assetADisplay,
    want_asset: policy,
    base_amount: '10000',
    offer_amount: '10000',
    want_amount: '30000000',
    covenant: relayCovenant,
  };
  mockChain.txJsonById.set(covTxid, {
    txid: covTxid,
    vout: [{ value: 10000, asset: assetADisplay, scriptpubkey: plan.spkHex }],
  });
  mockChain.extraFetch = async (u, _opts, respond) => {
    if (u.includes('/orderbook')) return respond(JSON.stringify({ offers: [offer] }), 200);
    return null;
  };

  const prep = await dex.prepareOnchainFill({
    mount: 'chain',
    base: assetADisplay,
    quote: policy,
    offerId: offer.offer_id,
    takeBase: '10000',
  });
  assert.match(prep.display.detail, /automatic self-transfer/);

  // Create live covenant hooks + a pre-built tx for Wallet 1 before switching.
  const hooks = dex.makeLiveCovenantHooks({
    receiveAddress: () => addr0,
    fee: { asset: policy, atoms: '500' },
    where: 'dex.covenantFill',
  });
  const w1 = engine.getWollet();
  const s1 = engine.getSigner();
  const prebuiltPset = net.txBuilder()
    .addExplicitRecipient(new lwk.Address(externalAddr), 5_000_000n, net.policyAsset())
    .feeRate(100)
    .finish(w1);
  const prebuiltHex = w1.finalize(s1.sign(prebuiltPset)).extractTx().toString();

  // Hold the withWollet queue busy so prep.exec() passes its outer gen check and queues
  // sendToAddress behind our busy task.
  let releaseBusy;
  let busyEntered;
  const enteredPromise = new Promise((r) => { busyEntered = r; });
  const busyGate = new Promise((r) => { releaseBusy = r; });
  const busyTask = engine.withWollet(async () => {
    busyEntered();
    await busyGate;
  });
  await enteredPromise;

  const execPromise = prep.exec();
  // Let exec() pass its outer gen check and enqueue sendToAddress's withWollet callback.
  await new Promise((r) => setTimeout(r, 10));

  // Switch to OTHER_MNEMONIC and fund it directly on the wollet so an unguarded sendToAddress
  // WOULD build, sign, and broadcast from Wallet 2 once busyGate opens!
  await engine.openFromPhrase(OTHER_MNEMONIC);
  const w2 = engine.getWollet();
  const w2Addr0 = w2.address(0).address().toUnconfidential();
  const w2Spk = Buffer.from(w2Addr0.scriptPubkey().bytes()).toString('hex');
  const w2FundHex = makeFundingHex(policy, w2Spk, 100_000_000n, '4e');
  const w2FundTx = new lwk.Transaction(w2FundHex);
  const w2FundTxid = w2FundTx.txid().toString();
  mockChain.addTx(w2Addr0.toString(), w2FundTxid, w2FundHex);
  const w2Upd = await engine.getClient().fullScan(w2);
  if (w2Upd) w2.applyUpdate(w2Upd);
  assert.equal(engine.utxosSerialized().length, 1);

  const broadcastsBefore = mockChain.broadcasts.length;
  releaseBusy();
  await busyTask;

  await assert.rejects(
    () => execPromise,
    /Wallet changed while send was queued/,
    'queued sendToAddress aborts before signing or broadcasting after wallet switch',
  );
  assert.equal(mockChain.broadcasts.length, broadcastsBefore, 'no tx broadcast from wrong wallet');
  assert.ok(
    engine.utxosSerialized().some((u) => u.txid === w2FundTxid),
    'Wallet 2 UTXO was never spent by stale queued sendToAddress',
  );

  // Stale makeLiveCovenantHooks must also refuse buildCovenantFillTx (via wollet/mnemonic getter)
  // AND broadcast BEFORE touching network or signing from Wallet 2.
  const dummyRecipe = {
    covenantTxid: covTxid,
    covenantVout: 0,
    covenantAsset: assetADisplay,
    creditAsset: revHex(policy),
    creditValue: '30000000',
    creditProg: '22'.repeat(32),
    covenantLocked: '10000',
    fillLeafHex: '51',
    controlBlockHex: 'c4' + '11'.repeat(32),
    partial: false,
  };
  await assert.rejects(
    () => hooks.buildCovenantFillTx(dummyRecipe),
    /Wallet changed during covenant fill/,
    'makeLiveCovenantHooks wollet/mnemonic getters refuse build/sign after wallet switch',
  );
  await assert.rejects(
    () => hooks.broadcast(prebuiltHex),
    /Wallet changed during covenant fill/,
    'makeLiveCovenantHooks broadcast aborts before POST /tx after wallet switch',
  );
  assert.equal(mockChain.broadcasts.length, broadcastsBefore, 'hooks.broadcast never posted tx after wallet switch');
});
