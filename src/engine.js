// The dual-chain wallet engine, running in the background service worker.
//
// One BIP39 mnemonic drives BOTH chains (first principle: every Sequentia
// wallet is dual-chain): the Sequentia side via SWK's Wollet/Signer, the
// Bitcoin testnet4 side via SWK's wasm BtcWallet — deriving the IDENTICAL
// shared tb1 address. Sequentia is transparent by default: receive addresses
// are unblinded (tb1), confidential (tsqb1) is an explicit opt-in parameter.
//
// wasm-bindgen forbids re-entrant &mut use of one object, so every scan and
// every build->broadcast runs through the withWollet() promise queue — the
// same load-bearing discipline as the web wallet.

import './shim.js';
import { signMessage as signClassicMessage, validateMessage } from './message-signing.js';
import { nextReceiveIndex, shownReceiveIndex } from '../vendor/receive-index.js';
import { rememberWallet, tagOf } from './mode.js';
import { walletStopped } from './wallet-stopped.js';
import init, {
  Mnemonic, Network, Signer, Wollet, Update, EsploraClient, Address, AssetId,
  Pset, Transaction, BtcWallet, stringToQr, Txid, findDelegationRecords, Bip, enclaveSighash,
} from '../pkg/lwk_wasm.js';
import { hydrateShim } from './shim.js';
import * as A from './assets.js';
import { sessionMnemonic } from './vault.js';
import { pignusSecret, xOnlyPubkey, signSchnorr } from './btcsign.js';
import { ESPLORA, T4_API, DEFAULT_FEERATE, BTC_FEERATE } from './config.js';
import { parseAtoms, fmtAtoms, stGet, stSet } from './util.js';
import { stripBip32 } from './psetbytes.js';
import { allowList, refusalWords, kitRefusal, UNREADABLE } from './psetscope.js';
import * as ownTxs from '../vendor/own-txs.js';
import { createMissBook, dropBeatenFrom, keepDropped } from './own-sends.js';
import { recordTxids } from '../vendor/stake-records.js';
import { drainPays } from './drain-shape.js';
import { reapplyUnseen, txInputs, walletInputs } from '../vendor/own-txs.js';
import { ownTx, applyOwnTx, createSyncGuard } from './replay-guard.js';
import { dueNow, markRaised, raiseRate, btcChildPlan } from '../vendor/speed-up.js';
import { HDKey, mnemonicToSeedSync, btc } from '../vendor/btc.js';
import { chainOf } from '../vendor/covenant-fill-host.js';

// ---- module state (rebuilt lazily after a service-worker restart) ----
let wasmReady = null;
let network = null, client = null, POLICY_HEX = '';
let signer = null, wollet = null, btcW = null, mnemonic = null;
// The maker credits of the wallet's resting orders arrive at taproot payouts its main
// (wpkh) wollet does not track; a second wollet over the signer's BIP86 descriptor
// watches them, once the wallet has placed an order (src/market.js).
let creditW = null, creditsOn = false;
let addrIndex = null;
let btcScanState = { balanceSats: 0n, externalNext: 0, changeNext: 0 };
let scannedOnce = false;
let _walletGen = 0;
let _rebuildCount = 0;
const GAP = 20;

// ---- wollet exclusivity queue ----
let _wolletQ = Promise.resolve();
export function withWollet(fn) {
  const run = _wolletQ.then(fn, fn);
  _wolletQ = run.then(() => {}, () => {});
  return run;
}

// ---- own-tx ring: re-apply recent own broadcasts after every scan Update ----
const _ownTxRing = [];
// The wallet holds a transaction it has just sent at once, before a scan shows it: the coins it
// spent leave the wallet's view and its change joins it. The kit takes a Transaction, never a
// PSET. A failure is said, never hidden: the wallet's view is then wrong until a scan.
export function holdOwnSend(w, tx) {
  try { w.applyTransaction(tx); } catch (e) { console.warn('[own send] not held before the next scan:', (e && e.message) || e); }
}
// `tx`: a kit Transaction (its text is its hex), kept for the replay below.
function noteOwnTx(tx) {
  try {
    const hex = tx && tx.toString ? String(tx.toString()) : null;
    if (!hex || !/^[0-9a-f]+$/i.test(hex)) return;
    if (_ownTxRing.some((e) => e.hex === hex)) return;
    _ownTxRing.push({ hex, at: Date.now() });
    while (_ownTxRing.length > 32) _ownTxRing.shift();
  } catch {}
}
// Sends a transaction of the wallet's and holds it at once in `holders` (the wallets whose coins it
// spends or pays). The transaction is extracted before anything is sent, so nothing after the
// broadcast can throw: a send that went out is never reported failed.
export async function broadcastOwn(tx, holders = [wollet]) {
  const gen = _walletGen;
  const txid = await client.broadcastTx(tx);
  if (_walletGen !== gen) return txid;
  for (const w of holders) if (w) holdOwnSend(w, tx);
  noteOwnTx(tx);
  return txid;
}
const toTx = (hex) => new Transaction(hex);
// Only those the scan has not returned: given a transaction the wollet already holds, the kit
// makes spendable again a change output the leaf wallet or another device spent since
// (vendor/own-txs.js). Those a scan shows beaten leave the list first (src/own-sends.js).
function reapplyOwnTxsTo(w) {
  const confirmed = new Set(w.transactions().filter((t) => t.height() != null).map((t) => t.txid().toString()));
  // Retain unconfirmed conflicts for the gone-spender rebuild guard.
  for (const d of dropBeatenFrom(ownTxs, w, [..._ownTxRing], toTx)) {
    if (!confirmed.has(d.by)) continue;
    forgetOwnTx(d.txid);
    recordDropped(d.txid, 'replaced', null);
  }
  ownTxs.reapplyUnseen(w, _ownTxRing, toTx);
}
function reapplyOwnTxs(w = wollet) { reapplyOwnTxsTo(w); }
function ownTxids() {
  const out = [];
  for (const e of _ownTxRing) { try { const id = toTx(e.hex).txid().toString(); if (!out.includes(id)) out.push(id); } catch {} }
  return out;
}
// The transactions a live staking note names (src/staking.js: stake-records.js liveNoteTxids): a node
// may still mine them, whatever the explorer shows, so they stay in the list.
let keptTxids = () => [];
export function setKeptTxids(fn) { keptTxids = fn; }
// Takes `txid` out of the list; -> how many entries left.
export function forgetOwnTx(txid) {
  let n = 0;
  for (let i = _ownTxRing.length - 1; i >= 0; i--) {
    try { if (toTx(_ownTxRing[i].hex).txid().toString() === txid) { _ownTxRing.splice(i, 1); n++; } } catch {}
  }
  return n;
}

// A join made again spends its family's coins, which the replay of the wallet's own sends shows spent
// by the family's own transactions: those leave the wallet's view for `f` alone (a build and its
// signing), from a scan of what the explorer shows, and are put back at once, so nothing else built
// meanwhile can spend coins a node may still hold a spend of. Runs inside the wollet's queue.
export async function withOwnTxsFreed(txids, f) {
  if (!txids || !txids.length) return f();
  const gen = _walletGen;
  const entryWollet = wollet;
  const keep = _ownTxRing.filter((e) => { try { return txids.includes(new Transaction(e.hex).txid().toString()); } catch { return false; } });
  for (const t of txids) forgetOwnTx(t);
  try {
    const u = await client.fullScan(entryWollet);
    if (_walletGen !== gen || wollet !== entryWollet) throw new Error('wallet changed');
    if (u) entryWollet.applyUpdate(u);
    return await f();
  } finally {
    if (_walletGen === gen && wollet === entryWollet) {
      _ownTxRing.push(...keep);
      try { reapplyOwnTxs(); } catch (e) { console.warn('[engine] replay restore failed:', e); }
    }
  }
}

// ---- own sends the network no longer has (src/own-sends.js) ----
const _misses = createMissBook();
let _dropped = [];   // [{ txid, at, why, type, deltas }], newest first: History says what became of them
const droppedKey = () => { try { return 'ext.droppedSends:' + tagOf(wollet.descriptor().toString()); } catch { return 'ext.droppedSends'; } };
function recordDropped(txid, why, row) {
  _dropped = keepDropped(_dropped, { txid, at: Date.now(), why, type: (row && row.type) || 'outgoing', deltas: (row && row.deltas) || {} });
  stSet('local', droppedKey(), _dropped).catch(() => {});
}
async function restoreDropped() {
  try { const v = await stGet('local', droppedKey()); _dropped = Array.isArray(v) ? v : []; } catch { _dropped = []; }
}
// Reads `/tx/<txid>` for each own send not in a block, at most once a minute each; a send gone at
// two reads a minute apart leaves the list and is recorded. -> the txids that left.
async function checkOwnSends() {
  const gen = _walletGen;
  const inBlock = new Set();
  try { for (const t of wollet.transactions()) if (t.height() != null) inBlock.add(t.txid().toString()); } catch {}
  let kept = [];
  try { kept = keptTxids() || []; } catch { kept = []; }
  const gone = [];
  for (const txid of ownTxids()) {
    // A transaction a live staking note names stays, whatever the explorer shows.
    if (inBlock.has(txid) || kept.includes(txid) || !_misses.due(txid)) continue;
    let status = null;
    try { status = (await fetch(`${ESPLORA}/tx/${txid}`, { cache: 'no-store' })).status; } catch {}
    if (_walletGen !== gen || !wollet) return [];
    if (_misses.note(txid, status)) gone.push(txid);
  }
  for (const txid of gone) {
    let row = null;
    try { row = seqHistory(200).find((r) => r.txid === txid) || null; } catch {}
    forgetOwnTx(txid);
    _misses.forget(txid);
    // History says it only for a send the wallet held: one touching none of its coins (a contract's
    // spend broadcast for a site) never showed there.
    if (row) recordDropped(txid, 'gone', row);
    console.warn('[own send] the network no longer has', txid, '- its coins are spendable again');
  }
  return gone;
}
// Only those the scan has not returned, and never one whose coin another
// transaction the wallet holds spends (vendor/own-txs.js replayPlan).

// Whether `tx` spends at least one coin belonging to `w` (an unspent coin or an
// input of an unconfirmed transaction the wallet holds). Used to keep foreign
// raw broadcasts out of the wallet's coin view and own-tx ring.
function spendsWalletCoin(w, tx) {
  if (!w || !tx) return false;
  const hex = tx && tx.toString ? String(tx.toString()) : null;
  const ins = hex ? txInputs(hex) : null;
  if (!ins || !ins.length) return false;
  const wanted = new Set(ins.map((c) => c.toLowerCase()));
  try {
    for (const u of w.utxos()) {
      const op = u.outpoint();
      if (wanted.has((op.txid().toString() + ':' + op.vout()).toLowerCase())) return true;
    }
    for (const t of w.transactions()) {
      if (t.height() != null) continue;
      for (const c of walletInputs(t)) {
        if (wanted.has(c.toLowerCase())) return true;
      }
    }
  } catch (e) {
    console.warn('[engine] spendsWalletCoin check failed:', (e && e.message) || e);
  }
  return false;
}

// Rebuild the Sequentia wollet from empty into a fresh instance, swapping it in
// only once the scan and replay complete. Runs inside sync()'s withWollet turn.
// Returns false if the wallet was closed or switched while the scan ran.
async function rebuildFromEmpty() {
  const gen = _walletGen;
  const entrySigner = signer;
  const entryNetwork = network;
  const entryCacheKey = wolletKey();
  if (!entrySigner || !entryNetwork) return false;
  const w = new Wollet(entryNetwork, entrySigner.wpkhSlip77Descriptor(), entrySigner.stakerPublicKey());
  w.checkStakingKey(entrySigner);
  const u = await client.fullScan(w);
  if (_walletGen !== gen || signer !== entrySigner) return false;
  if (u) w.applyUpdate(u);
  try { reapplyOwnTxs(w); } catch (e) { console.warn('[engine] reapplyOwnTxs failed (rebuildFromEmpty):', (e && e.message) || e); }
  if (u) {
    try {
      const b64 = u.serializeEncryptedBase64(w.descriptor());
      if (_walletGen !== gen || signer !== entrySigner) return false;
      await idbPut(entryCacheKey, b64);
      if (_walletGen !== gen || signer !== entrySigner) return false;
      await idbPut(entryCacheKey + ':at', Date.now());
      if (_walletGen !== gen || signer !== entrySigner) return false;
      _cacheRestored = false; _cachePersisted = true;
    } catch (e) {
      console.warn('[engine] scan cache base persist failed (rebuildFromEmpty):', (e && e.message) || e);
      if (_walletGen !== gen || signer !== entrySigner) return false;
      _cacheRestored = false; _cachePersisted = false;
    }
  } else {
    try {
      if (_walletGen !== gen || signer !== entrySigner) return false;
      await idbPut(entryCacheKey, null);
      if (_walletGen !== gen || signer !== entrySigner) return false;
      await idbPut(entryCacheKey + ':at', null);
    } catch {}
    if (_walletGen !== gen || signer !== entrySigner) return false;
    _cacheRestored = false; _cachePersisted = false;
  }
  wollet = w;
  _rebuildCount++;
  return true;
}

const _syncGuard = createSyncGuard({
  getWollet: () => wollet,
  getWalletGen: () => _walletGen,
  ring: _ownTxRing,
  toTx: (hex) => new Transaction(hex),
  esploraUrl: ESPLORA,
  rebuildFromEmpty,
});

// ---- IndexedDB scan-state cache (instant cold start) ----
const IDB_NAME = 'swk-wallet', IDB_STORE = 'scan';
function idbOpen() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(IDB_NAME, 1);
    r.onupgradeneeded = () => { try { r.result.createObjectStore(IDB_STORE); } catch {} };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function idbGet(key) {
  try {
    const db = await idbOpen();
    return await new Promise((res) => {
      const q = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(key);
      q.onsuccess = () => res(q.result || null);
      q.onerror = () => res(null);
    });
  } catch { return null; }
}
async function idbPut(key, val) {
  try {
    const db = await idbOpen();
    await new Promise((res) => {
      const q = db.transaction(IDB_STORE, 'readwrite').objectStore(IDB_STORE).put(val, key);
      q.onsuccess = () => res();
      q.onerror = () => res();
    });
  } catch {}
}
function wolletKey() {
  try { return 'upd:' + wollet.descriptor().toString(); } catch { return 'upd:default'; }
}
// The cache is only useful as a FROM-EMPTY base (fullScan Updates are relative
// to the wollet state at scan time), so exactly one kind of update is persisted:
// one computed against an empty wollet, aged out weekly.
let _cacheRestored = false, _cachePersisted = false;
const CACHE_BASE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
async function restoreWolletState() {
  const gen = _walletGen;
  const entryWollet = wollet;
  const entryKey = wolletKey();
  if (!entryWollet) return false;
  try {
    const at = Number(await idbGet(entryKey + ':at') || 0);
    if (_walletGen !== gen || wollet !== entryWollet) return false;
    if (at && Date.now() - at > CACHE_BASE_MAX_AGE_MS) {
      await idbPut(entryKey, null); await idbPut(entryKey + ':at', null);
      return false;
    }
    const b64 = await idbGet(entryKey);
    if (!b64 || _walletGen !== gen || wollet !== entryWollet) return false;
    entryWollet.applyUpdate(Update.deserializeDecryptedBase64(b64, entryWollet.descriptor()));
    try { reapplyOwnTxs(entryWollet); } catch (e) { console.warn('[engine] reapplyOwnTxs failed (restoreWolletState):', (e && e.message) || e); }
    _cacheRestored = true;
    return true;
  } catch { return false; }
}
async function refreshScanCacheBase() {
  if (_cacheRestored || _cachePersisted || !signer || !wollet) return;
  const gen = _walletGen;
  const entrySigner = signer;
  const entryNetwork = network;
  const entryCacheKey = wolletKey();
  try {
    const w2 = new Wollet(entryNetwork, entrySigner.wpkhSlip77Descriptor(), entrySigner.stakerPublicKey());
    w2.checkStakingKey(entrySigner);
    const u2 = await withWollet(() => (_walletGen === gen && signer === entrySigner ? client.fullScan(w2) : null));
    if (!u2 || _walletGen !== gen || signer !== entrySigner) return;
    await idbPut(entryCacheKey, u2.serializeEncryptedBase64(w2.descriptor()));
    if (_walletGen !== gen || signer !== entrySigner) return;
    await idbPut(entryCacheKey + ':at', Date.now());
    if (_walletGen === gen && signer === entrySigner) _cachePersisted = true;
  } catch {}
}

// ---- boot ----
export async function ensureWasm() {
  if (!wasmReady) {
    wasmReady = (async () => {
      await hydrateShim();
      await A.restoreCaches();
      await init();
      network = Network.sequentiaTestnet();
      POLICY_HEX = network.policyAsset().toString();
      A.setPolicyHex(POLICY_HEX);
      client = new EsploraClient(network, ESPLORA, false, 1, false);
    })();
  }
  await wasmReady;
}

export function isOpen() { return !!wollet; }
export function getMnemonic() { return mnemonic; }
export function getPolicyHex() { return POLICY_HEX; }
export function getNetworkName() { return 'sequentia-testnet'; }

// Bring the wallet up from the session mnemonic (no-op if already up, rebuilds
// silently after a service-worker restart). Returns false while locked.
// `guard`: whether the wallet a caller captured is still the one open; once it is not, nothing
// is opened for that caller.
export async function ensureOpen(guard = null) {
  const check = () => { if (guard && !guard()) throw walletStopped(); };
  check();
  await ensureWasm();
  check();
  if (wollet) return true;
  const phrase = await sessionMnemonic();
  check();
  if (!phrase) return false;
  await openFromPhrase(phrase, guard);
  check();
  return true;
}

export async function openFromPhrase(phrase, guard = null) {
  const check = () => { if (guard && !guard()) throw walletStopped(); };
  check();
  await ensureWasm();
  check();
  const gen = ++_walletGen;
  const prevPub = signer ? (() => { try { return signer.stakerPublicKey(); } catch { return null; } })() : null;
  mnemonic = phrase.trim().replace(/\s+/g, ' ');
  const m = new Mnemonic(mnemonic);
  signer = new Signer(m, network);
  // Built with the staking key (m/2/0): the coins at the wallet's staking address are the wallet's
  // like any other, counted in its balance and spent by an ordinary send (the kit's
  // `stakingKeyCoins()`; the record and stake outputs there are never selected).
  wollet = new Wollet(network, signer.wpkhSlip77Descriptor(), signer.stakerPublicKey());
  // The staking key is the signer's own (m/2/0 under its master key): a wrong one would have the
  // wallet count coins its signer cannot spend.
  wollet.checkStakingKey(signer);
  const nextPub = (() => { try { return signer.stakerPublicKey(); } catch { return null; } })();
  if (prevPub !== nextPub) { try { onWalletChange(); } catch {} walletChanged(); }
  creditW = null; creditsOn = false;
  btcW = new BtcWallet(T4_API);
  addrIndex = null;
  scannedOnce = false;
  _cacheRestored = false; _cachePersisted = false;
  _syncing = null;
  _ownTxRing.length = 0;
  _syncGuard.reset();
  // The wallet's tag keys what is kept for each wallet (its mode, its leaf operator).
  check();
  try { await rememberWallet(tagOf(wollet.descriptor().toString())); } catch {}
  if (_walletGen !== gen || !wollet) return;
  check();
  await restoreWolletState();
  if (_walletGen !== gen || !wollet) return;
  check();
  await restoreDropped();
  if (_walletGen !== gen || !wollet) return;
  check();
  // Restore the receive index across service-worker restarts: a fresh worker
  // otherwise serves addresses from the (possibly stale) restored scan view
  // and can hand out an already-used address before the first sync.
  try {
    const s = await stGet('local', 'ext.addrIndex');
    if (_walletGen !== gen || !wollet) return;
    if (s && s.desc === wollet.descriptor().toString() && Number.isInteger(s.index)) addrIndex = shownReceiveIndex(s.index, unifiedNextUnused());
  } catch {}
}

// Validate a mnemonic without opening anything (onboarding import).
export async function validateMnemonic(phrase) {
  await ensureWasm();
  new Mnemonic(phrase.trim().replace(/\s+/g, ' '));   // throws if invalid
  return true;
}
export async function randomMnemonic(words = 12) {
  await ensureWasm();
  return Mnemonic.fromRandom(words).toString();
}

let onWalletChange = () => {};
const extraWalletHooks = [];
export function setWalletChangeHook(fn) { onWalletChange = fn; }
// More listeners besides the one above (which staking holds): every one is told, each on its own.
export function addWalletChangeHook(fn) { extraWalletHooks.push(fn); }
function walletChanged() {
  for (const f of extraWalletHooks) { try { f(); } catch {} }
}

export function closeWallet() {
  _walletGen++;
  signer = null; wollet = null; btcW = null; mnemonic = null;
  creditW = null; creditsOn = false;
  addrIndex = null; scannedOnce = false;
  _cacheRestored = false; _cachePersisted = false;
  _syncing = null;
  _ownTxRing.length = 0;
  _dropped = [];
  try { onWalletChange(); } catch {}
  walletChanged();
  _syncGuard.reset();
}

// ---- sync ----
// A scan and its apply are one job on the wallet: a send between the two would change the
// wallet's status, and the kit then refuses the update ("Update created on a wallet with status …").
// A send pressed during a scan waits for it, as it already waited for the scan itself.
// The wallet's own sends not returned yet are applied again to the wallet scanned.
function scanInto(w) {
  const gen = _walletGen;
  return withWollet(async () => {
    if (_walletGen !== gen || !wollet) return;
    const u = await client.fullScan(w);
    if (_walletGen !== gen || !wollet) return;
    if (u) w.applyUpdate(u);
    reapplyOwnTxsTo(w);
  });
}
let _syncing = null;
export async function sync() {
  if (!wollet) throw new Error('wallet is locked');
  if (_syncing) return _syncing;   // coalesce concurrent callers into one pass
  const gen = _walletGen;
  const run = (async () => {
    try {
      await withWollet(async () => {
        if (_walletGen !== gen || !wollet) return;
        const entryWollet = wollet;
        const upd = await client.fullScan(entryWollet);
        if (_walletGen !== gen || wollet !== entryWollet) return;
        if (upd) {
          entryWollet.applyUpdate(upd);
          try { reapplyOwnTxs(entryWollet); } catch (e) { console.warn('[engine] reapplyOwnTxs failed (sync):', (e && e.message) || e); }
        }
        await _syncGuard.afterScan(!!upd, gen);
      });
      if (_walletGen !== gen || !wollet) return;
      if (creditsOn) {
        try {
          await withWollet(async () => {
            if (_walletGen !== gen || !wollet) return;
            const cw = creditWollet();
            if (!cw) return;
            const cu = await client.fullScan(cw);
            if (_walletGen !== gen || creditW !== cw) return;
            if (cu) {
              cw.applyUpdate(cu);
              try { reapplyOwnTxs(cw); } catch (e) { console.warn('[engine] reapplyOwnTxs failed (credit):', (e && e.message) || e); }
            }
          });
        } catch (e) { console.warn('[engine] maker credits not scanned:', (e && e.message) || e); }
      }
      if (_walletGen !== gen || !wollet) return;
      if ((await checkOwnSends()).length) {
        await scanInto(wollet);
        if (_walletGen !== gen || !wollet) return;
        if (creditsOn) { try { await scanInto(creditWollet()); } catch {} }
      }
      if (_walletGen !== gen || !wollet) return;
      try {
        const btcRes = await btcScanRaw();
        if (_walletGen === gen && wollet) btcScanState = btcRes;
      } catch {}
      if (_walletGen !== gen || !wollet) return;
      refreshScanCacheBase();   // off-path; no-op once a base exists
      scannedOnce = true;
      // Past anything used on either chain; an address New code moved to stays while it is unused,
      // within what a restore from the phrase finds (vendor/receive-index.js).
      addrIndex = shownReceiveIndex(addrIndex, unifiedNextUnused());
      persistAddrIndex();
      await stSet('local', 'ext.balCache', serializeBalances());
      await stSet('local', 'ext.lastSyncAt', Date.now());
    } finally {
      if (_syncing === run) _syncing = null;
    }
  })();
  _syncing = run;
  return run;
}

// A sync whose scan starts now: one already running began before whatever the caller
// just broadcast, so it is let finish first. A spend built after this sees every coin the
// wallet's own last transactions spent.
export async function syncFresh() {
  if (_syncing) { try { await _syncing; } catch {} }
  return sync();
}

export async function syncIfStale(maxAgeMs = 120000) {
  const at = (await stGet('local', 'ext.lastSyncAt')) || 0;
  if (scannedOnce && Date.now() - at < maxAgeMs) return;
  await sync();
}

async function btcScanRaw() {
  const s = await btcW.scan(mnemonic);
  return {
    balanceSats: BigInt(s.balanceSats ?? s.balance_sats ?? 0),
    externalNext: Number(s.externalNext ?? s.external_next ?? 0),
    changeNext: Number(s.changeNext ?? s.change_next ?? 0),
  };
}

// ---- balances ----
function mainBal() {
  try { return wollet.balance().toJSON(); } catch { return {}; }
}
// One figure per asset: the wallet's coins and the maker credits it has been paid.
function balObj() {
  const b = { ...mainBal() };
  if (creditW) {
    try {
      for (const [h, v] of Object.entries(creditW.balance().toJSON())) b[h] = (BigInt(b[h] || 0) + BigInt(v)).toString();
    } catch {}
  }
  return b;
}
function serializeBalances() {
  const seq = {};
  for (const [h, v] of Object.entries(balObj())) seq[h] = String(v);
  return { seq, btc: btcScanState.balanceSats.toString() };
}
// {seq:{hex:atomsStr}, btc:atomsStr, scanned:bool}. Falls back to the persisted
// snapshot before the first real scan, so the popup paints instantly.
export async function balances(guard = null) {
  const check = () => { if (guard && !guard()) throw walletStopped(); };
  check();
  if (!wollet) throw new Error('wallet is locked');
  if (scannedOnce) return { ...serializeBalances(), scanned: true };
  const c = await stGet('local', 'ext.balCache');
  check();
  if (c) return { ...c, scanned: false };
  return { ...serializeBalances(), scanned: false };
}
export function availableFor(hex) {
  if (hex === 'BTC') return btcScanState.balanceSats;
  const b = mainBal();
  return BigInt(b[hex] || 0n);
}

// ---- addresses (shared tb1 across both chains; confidential is opt-in) ----
function unifiedNextUnused() {
  let lwkNext = 0;
  try { lwkNext = wollet.address(undefined).index(); } catch {}
  return Math.max(lwkNext, btcScanState.externalNext);
}
// Fire-and-forget: remember the served index per descriptor so a worker
// restart never cycles the receive address backwards.
function persistAddrIndex() {
  try { stSet('local', 'ext.addrIndex', { desc: wollet.descriptor().toString(), index: addrIndex }).catch(() => {}); } catch {}
}
// The receive index the wallet hands out next (null before the first sync of a wallet
// with nothing kept): what the leaf wallet's `care` scans claims up to, and 20 more.
export function receiveIndex() { return addrIndex; }
// The Bitcoin keys the kit wallet has used: how many of each chain to look at, and the next
// change index (the Bitcoin ark's board reads the coins at those keys).
export function btcWindow() {
  return { lim: Math.max(btcScanState.externalNext, btcScanState.changeNext) + 20, changeNext: btcScanState.changeNext };
}

// The scriptPubKey of the wallet's first receive address (index 0), which names the wallet to
// the testnet faucet (vendor/faucet-wallet.js).
export function firstScriptPubKey() {
  if (!wollet) throw new Error('wallet is locked');
  return wollet.address(0).address().scriptPubkey().bytes();
}

export function currentAddress(confidential = false) {
  if (!wollet) throw new Error('wallet is locked');
  const r = wollet.address(addrIndex == null ? undefined : addrIndex);
  addrIndex = r.index();
  persistAddrIndex();
  const a = r.address();
  const addr = confidential ? a : a.toUnconfidential();
  return { address: addr.toString(), index: addrIndex, confidential };
}
// What a close of this wallet's own Lightning channel may pay: the scripts of its receive
// addresses, from the first to a hundred past the next unused one (the same tb1 script on both
// chains). Every device signer is told them when it is built (vendor/seqln.js
// setOwnCloseScripts), so a close another device of this wallet started is one it signs too.
// Hex, kept per wallet and grown as the wallet's addresses are used.
const OWN_CLOSE_SCRIPTS_PAST = 100;
let _ownClose = { desc: null, upTo: 0, hex: [] };
export function ownCloseScripts() {
  if (!wollet) return [];
  try {
    const desc = wollet.descriptor().toString();
    if (_ownClose.desc !== desc) _ownClose = { desc, upTo: 0, hex: [] };
    const upTo = unifiedNextUnused() + OWN_CLOSE_SCRIPTS_PAST;
    for (let i = _ownClose.upTo; i < upTo; i++) {
      _ownClose.hex.push(Array.from(wollet.address(i).address().scriptPubkey().bytes(), (x) => x.toString(16).padStart(2, '0')).join(''));
      _ownClose.upTo = i + 1;
    }
  } catch { /* the wallet is busy: what was derived so far stands */ }
  return _ownClose.hex.slice();
}

// The payment name's stock of codes (vendor/name-stock.js): the address at `index`, the first
// index neither chain has seen paid, and the index Receive shows (null before one is shown).
export function addressAt(index) {
  if (!wollet) throw new Error('wallet is locked');
  if (!Number.isInteger(index) || index < 0) throw new Error('no address index');
  return wollet.address(index).address().toUnconfidential().toString();
}
export function nextUnusedIndex() { if (!wollet) throw new Error('wallet is locked'); return unifiedNextUnused(); }
export function shownIndex() { return addrIndex; }
// New code, and developer mode's New address: an address not shown before, within the twenty past
// the last one paid that a restore from the phrase reads (vendor/receive-index.js).
export function newAddress(confidential = false) {
  if (!wollet) throw new Error('wallet is locked');
  addrIndex = nextReceiveIndex(addrIndex, unifiedNextUnused());
  return currentAddress(confidential);
}
// The wallet's first address no payment has reached, unconfidential, without moving the one
// Receive shows: where the wallet moves its own coins (a confidential payment's coins, moved out of
// the tree first).
export function freshAddress() {
  if (!wollet) throw new Error('wallet is locked');
  return wollet.address(undefined).address().toUnconfidential().toString();
}
// QR data URI with the BARE address as payload (universally scannable on both
// chains — deliberately NOT Address.QRCodeUri(), whose payload is a wrong-network
// liquidnetwork: URI).
export function qrFor(payload) {
  return stringToQr(payload);
}

// The raw wasm Address object at the current receive index (for callers that
// need the object, e.g. the DEX swap builder). Confidential opt-in.
export function rawAddress(confidential = false) {
  if (!wollet) throw new Error('wallet is locked');
  const r = wollet.address(addrIndex == null ? undefined : addrIndex);
  addrIndex = r.index();
  persistAddrIndex();
  const a = r.address();
  return confidential ? a : a.toUnconfidential();
}

// Whether `text` is a confidential Sequentia address (`tsqb1…`): a payment to it is made on the
// chain, blinded (src/confidential-send.js). Anything that is not an address answers false.
export function isConfidentialAddress(text) {
  try { return new Address(String(text || '').trim()).isBlinded(); } catch { return false; }
}

// Track a self-broadcast tx from another module (the DEX fill path).
// `tx`: a kit Transaction.
export function noteOwn(tx) { noteOwnTx(tx); }

// Hold and note a self-broadcast Transaction (or finalized PSET) on the wallet.
// Safe to call after broadcast: a wallet lock/switch or extract failure logs cleanly
// and never reports an already-broadcast transaction as failed.
export function holdOwnTx(txOrPset, where = 'holdOwnTx', expectedGen = null) {
  if (!wollet) return false;
  if (expectedGen != null && _walletGen !== expectedGen) return false;
  let tx;
  try {
    tx = ownTx(txOrPset);
  } catch (e) {
    console.warn(`[engine] ownTx extract failed (${where}):`, (e && e.message) || e);
    return false;
  }
  const ok = applyOwnTx(wollet, tx, where);
  noteOwnTx(tx);
  return ok;
}

// ---- fee application (any-asset fees, open fee market) ----
function applyFee(b, feeHex) {
  if (feeHex && feeHex !== POLICY_HEX) return b.feeRate(DEFAULT_FEERATE).feeAsset(new AssetId(feeHex), A.feeRateFor(feeHex));
  return b.feeRate(A.policyFeeRate());
}

// ---- prepared sends (two-phase: prepare -> review in UI -> confirm) ----
const prepared = new Map();
let prepSeq = 0;
function stash(entry) {
  const id = 'p' + (++prepSeq) + '.' + Date.now();
  prepared.set(id, { ...entry, at: Date.now() });
  // Drop stale entries (10 min) so an abandoned review can't linger forever.
  for (const [k, v] of prepared) if (Date.now() - v.at > 600000) prepared.delete(k);
  return id;
}

// Sequentia send. rows: [{addr, amtS, asset, drain?}]; feeAssetHex '' => tSEQ;
// feeRateS optional (the fee asset's OWN units/vByte). A row marked `drain` (Max of tSEQ, see
// seqSendMax), the only row, is sent as the kit's drain when it still may be: every tSEQ coin the
// wallet counts as its own (maxCoins) goes in and all of it, less the fee, goes to that address,
// with no change; the review shows what the drain pays.
export async function prepareSeqSend(rows, feeAssetHex, feeRateS) {
  if (!wollet) throw new Error('wallet is locked');
  const { b, review, feeHex, drainTo } = seqSendBuilder(rows, feeAssetHex, feeRateS);
  const pset = await withWollet(async () => b.finish(wollet));
  if (drainTo) review[0].atoms = drainedAtoms(pset, drainTo).toString();
  // Best-effort fee estimate for the review — never the source of truth.
  let feeEst = null;
  try { const f = wollet.psetDetails(pset).balance().fee(); if (f != null) feeEst = String(f); } catch {}
  // psetDetails throws on Sequentia's explicit outputs: the fee is then read off the transaction's
  // own fee output (the one with an empty script), as the web wallet's review does.
  if (feeEst == null) feeEst = psetFeeAtoms(pset);
  const id = stash({ kind: 'seq', pset, feeHex });
  return { id, review: { network: 'Sequentia testnet', rows: review, feeAssetHex: feeHex, feeMeta: A.assetMeta(feeHex), feeEst } };
}

// The kit's builder for a Sequentia send, its fee set, unfinished. `pin` hands the kit only those
// coins (OutPoints), for Max of what is in a block.
function seqSendBuilder(rows, feeAssetHex, feeRateS, { pin = null } = {}) {
  let b = network.txBuilder();
  const review = [];
  const feeHex = (feeAssetHex && feeAssetHex !== POLICY_HEX) ? feeAssetHex : POLICY_HEX;
  const drainTo = rows.length === 1 && rows[0].drain && mayDrain(rows[0].asset, feeHex, rows[0].addr) ? rows[0].addr : null;
  // The drain is handed the coins Max counts: without coins chosen the kit drains every one.
  if (drainTo) pin = maxCoins(POLICY_HEX).map((c) => c.outpoint);
  else if (rows.length === 1 && rows[0].drain && !(Number(rows[0].amtS) > 0)) throw new Error('nothing left to send after the fee');
  if (pin) b = b.setWalletUtxos(pin);
  for (const r of rows) {
    const a = new Address(r.addr);
    if (a.isMainnet()) throw new Error('That looks like a mainnet address; this is a Sequentia testnet wallet.');
    if (drainTo) { b = b.drainLbtcWallet().drainLbtcTo(a); review.push({ addr: r.addr, atoms: '0', hex: r.asset }); continue; }
    const sats = parseAtoms(r.amtS, A.sendPrecision(r.asset));
    if (sats <= 0n) throw new Error('amount must be greater than zero');
    const assetId = new AssetId(r.asset);
    if (a.isBlinded()) b = r.asset === POLICY_HEX ? b.addLbtcRecipient(a, sats) : b.addRecipient(a, sats, assetId);
    else b = b.addExplicitRecipient(a, sats, assetId);
    review.push({ addr: r.addr, atoms: sats.toString(), hex: r.asset });
  }
  const feeR = Number(A.feeRateFor(feeHex));
  const feePrec = A.assetMeta(feeHex).precision || 0;
  b = b.feeRate(feeRateS ? (parseFloat(feeRateS) * Math.pow(10, feePrec) * feeR / 1e5)
                         : (feeHex === POLICY_HEX ? A.policyFeeRate() : DEFAULT_FEERATE));
  if (feeAssetHex && feeAssetHex !== POLICY_HEX) b = b.feeAsset(new AssetId(feeAssetHex), A.feeRateFor(feeAssetHex));
  return { b, review, feeHex, drainTo };
}

// Whether a transaction not in a block yet is the wallet's own, so that nobody else can replace it:
// every input is a coin of the wallet, and each of those coins is in a block or comes from such a
// transaction of the wallet's, all the way down to a block. A swap, or any transaction with someone
// else's input, is not: the other side can still replace it. -> (txid) => boolean. One rule, for
// Max (maxCoins) and for the staking module's `spendsOnlyOwn`.
export function ownUnconfirmed() {
  const txs = new Map();
  try { for (const t of wollet.transactions()) txs.set(t.txid().toString(), t); } catch {}
  const known = new Map();
  const own = (id, depth) => {
    if (known.has(id)) return known.get(id);
    known.set(id, false);
    const t = txs.get(id);
    let ok = !!t && depth < 100;
    try {
      const ins = ok ? t.inputs() : [];
      ok = ok && ins.length > 0;
      for (const i of ins) {
        const o = i.get();
        if (!o || (o.height() == null && !own(o.outpoint().txid().toString(), depth + 1))) { ok = false; break; }
      }
    } catch { ok = false; }
    known.set(id, ok);
    return ok;
  };
  return (id) => own(id, 0);
}
// The coins of `hex` Max spends: those in a block, and the change of the wallet's own sends not in
// a block yet (ownUnconfirmed). A payment with anyone else's input not in a block yet is left out:
// its sender can still replace it.
function maxCoins(hex) {
  const isOwn = ownUnconfirmed();
  const out = [];
  for (const u of spendableCoins()) {
    let a = null; try { a = u.unblinded().asset().toString(); } catch { continue; }
    if (a !== hex) continue;
    const op = u.outpoint();
    if (u.height() == null && !isOwn(op.txid().toString())) continue;
    out.push({ outpoint: op, atoms: BigInt(u.unblinded().value()) });
  }
  return out;
}
// Send's figures for a Sequentia asset: `available`, what the coins Max counts hold (maxCoins), and
// `arriving`, someone else's payments not in a block yet, which no figure that can be spent counts.
export function sendFigures(hex) {
  if (!wollet) throw new Error('wallet is locked');
  const counted = maxCoins(hex);
  const ids = new Set(counted.map((c) => c.outpoint.txid().toString() + ':' + c.outpoint.vout()));
  let available = 0n, arriving = 0n;
  for (const c of counted) available += c.atoms;
  for (const u of spendableCoins()) {
    let a = null; try { a = u.unblinded().asset().toString(); } catch { continue; }
    if (a !== hex) continue;
    const op = u.outpoint();
    if (!ids.has(op.txid().toString() + ':' + op.vout())) arriving += BigInt(u.unblinded().value());
  }
  return { available: available.toString(), arriving: arriving.toString() };
}
// Max of tSEQ is the kit's drain of the coins Max counts, when the fee is paid in tSEQ and the
// address is in the clear.
function mayDrain(asset, feeHex, addr) {
  if (asset !== POLICY_HEX || feeHex !== POLICY_HEX) return false;
  try { if (new Address(addr).isBlinded()) return false; } catch { return false; }
  return maxCoins(POLICY_HEX).length > 0;
}
// What a drained payment pays its address (src/drain-shape.js): the tSEQ of its outputs to that
// address's script, beside the fee and at most one carrier, which is never a payment and never shown.
function drainedAtoms(pset, addr) {
  const spk = new Address(addr).scriptPubkey().toString();
  const outs = pset.outputs().map((o) => {
    let script = '', value = null, asset = null;
    try { const k = o.scriptPubkey(); script = k ? String(k.toString()) : ''; } catch {}
    try { const v = o.amount(); value = v == null ? null : BigInt(v); } catch {}
    try { const a = o.asset(); asset = a ? a.toString() : null; } catch {}
    return { script, value, asset };
  });
  return drainPays(outs, spk, POLICY_HEX);
}

// Max of a Sequentia asset to `addr`, its fee in `feeAssetHex` at `feeRateS` (as prepareSeqSend
// takes them) -> { atoms, amtS, drain }. Of the asset the fee is paid in: tSEQ to an address in the
// clear is the kit's drain of the coins Max counts (maxCoins; drain: true; the amount is what it
// pays); otherwise what those coins hold, less the fee the kit sizes with them alone.
// Of another asset: its balance, the fee paid from the fee's asset.
export async function seqSendMax({ asset, addr, feeAssetHex, feeRateS }) {
  if (!wollet) throw new Error('wallet is locked');
  // Which coins are in a block is read now: a scan from before a block reads them as not.
  await syncFresh();
  const feeHex = (feeAssetHex && feeAssetHex !== POLICY_HEX) ? feeAssetHex : POLICY_HEX;
  if (asset !== feeHex) {
    const n = availableFor(asset);
    if (n <= 0n) throw new Error('nothing left to send after the fee');
    return { atoms: n.toString(), amtS: fmtAtoms(n, A.sendPrecision(asset)), drain: false };
  }
  addr = String(addr || '').trim();
  if (!addr) throw new Error('enter the address first, so the fee can be sized');
  const prec = A.sendPrecision(asset);
  if (mayDrain(asset, feeHex, addr)) {
    const { b } = seqSendBuilder([{ addr, asset, amtS: '0', drain: true }], feeAssetHex, feeRateS);
    const pset = await withWollet(async () => b.finish(wollet));
    const n = drainedAtoms(pset, addr);
    return { atoms: n.toString(), amtS: fmtAtoms(n, prec), drain: true };
  }
  const coins = maxCoins(asset);
  let max = coins.reduce((n, c) => n + c.atoms, 0n);
  const pin = coins.map((c) => c.outpoint);
  // The kit says what is missing for the fee; take it off and build again.
  for (let i = 0; i < 6 && max > 0n; i++) {
    try {
      const { b } = seqSendBuilder([{ addr, asset, amtS: fmtAtoms(max, prec) }], feeAssetHex, feeRateS, { pin });
      await withWollet(async () => b.finish(wollet));
      return { atoms: max.toString(), amtS: fmtAtoms(max, prec), drain: false };
    } catch (e) {
      const k = /missing (\d+) units/i.exec(String((e && e.message) || e));
      if (!k) throw e;
      max -= BigInt(k[1]);
    }
  }
  throw new Error('nothing left to send after the fee');
}

// The fee a built transaction pays: its explicit fee output (the one with an empty script).
function psetFeeAtoms(pset) {
  try {
    for (const o of pset.outputs()) {
      const spk = o.scriptPubkey(); const script = spk ? String(spk.toString()) : '';
      if (script === '' && o.asset() && o.amount() != null) return String(o.amount());
    }
  } catch {}
  return null;
}

// Two coin lists, and which one each reader takes. `spendableCoins()` is every coin the kit may
// select and sign, those at the staking address included: whatever the kit builds and signs
// (`finish`, `setWalletUtxos`) reads it, and so does every figure meant to match the balance.
// `wollet.utxos()` is the descriptor's coins alone: a path that hands coins to a site, which
// derives and signs them by their (chain, index), reads that (`utxosSerialized`, src/dex.js,
// src/market.js), so it never meets a coin of the staking address.
export function spendableCoins() {
  return typeof wollet.spendableUtxos === 'function' ? wollet.spendableUtxos() : wollet.utxos();
}

// The wallet's confidential coins of assets other than `hex`, never the Sequence token's (which may
// be staked): [{ txid, vout, hex, atoms }] as strings, for a confidential payment that hides which
// asset it pays among the assets it spends (vendor/confidential-pay.js).
export function otherConfidentialCoins(hex) {
  if (!wollet) throw new Error('wallet is locked');
  const out = [];
  try {
    for (const u of spendableCoins()) {
      const sec = u.unblinded();
      if (!sec.isExplicit || sec.isExplicit()) continue;
      const a = sec.asset().toString();
      if (a === hex || a === POLICY_HEX) continue;
      const op = u.outpoint();
      out.push({ txid: op.txid().toString(), vout: op.vout(), hex: a, atoms: String(sec.value()) });
    }
  } catch (e) { console.warn('[send] confidential coins:', e && e.message); return []; }
  return out;
}

// A payment of `amount` atoms of `asset` to the confidential address `addr`, made so that its amount
// is hidden (vendor/confidential-pay.js): beside it, `own` atoms to the wallet's own confidential
// address, and each of `others` (otherConfidentialCoins) spent in full to it, with every coin of the
// asset, so the asset is hidden among theirs. The fee is paid in the asset. Prepared as any send.
export async function prepareConfidentialSend({ addr, asset, amount, own = '0', others = [] }) {
  if (!wollet) throw new Error('wallet is locked');
  const to = new Address(addr);
  if (!to.isBlinded()) throw new Error('not a confidential address');
  const id = new AssetId(asset);
  const a = BigInt(amount), mine = BigInt(own);
  let b = network.txBuilder();
  b = asset === POLICY_HEX ? b.addLbtcRecipient(to, a) : b.addRecipient(to, a, id);
  if (mine > 0n) {
    const me = wollet.address(undefined).address(); // the wallet's own address, confidential
    b = asset === POLICY_HEX ? b.addLbtcRecipient(me, mine) : b.addRecipient(me, mine, id);
    const sums = new Map();
    for (const o of others) sums.set(o.hex, (sums.get(o.hex) || 0n) + BigInt(o.atoms));
    for (const [x, v] of sums) b = b.addRecipient(me, v, new AssetId(x));
    if (others.length) {
      const pick = [];
      const coins = spendableCoins();
      for (const u of coins) { try { if (u.unblinded().asset().toString() === asset) pick.push(u.outpoint()); } catch {} }
      for (const o of others) {
        const u = coins.find((x) => { const p = x.outpoint(); return p.txid().toString() === o.txid && p.vout() === o.vout; });
        if (u) pick.push(u.outpoint());
      }
      b = b.setWalletUtxos(pick);
    }
  }
  b = asset === POLICY_HEX ? b.feeRate(A.policyFeeRate()) : b.feeRate(DEFAULT_FEERATE).feeAsset(id, A.feeRateFor(asset));
  const pset = await withWollet(async () => b.finish(wollet));
  const prepId = stash({ kind: 'seq', pset, feeHex: asset });
  return { id: prepId, review: { rows: [{ addr, atoms: a.toString(), hex: asset }], feeAssetHex: asset, feeMeta: A.assetMeta(asset), feeEst: psetFeeAtoms(pset) } };
}

// Bitcoin testnet4 send (sats; feeRate sat/vB). BtcWallet builds + signs.
export async function prepareBtcSend(dest, amtS, feeRateS) {
  if (!btcW) throw new Error('wallet is locked');
  const sats = parseAtoms(amtS, 8);
  if (sats <= 0n) throw new Error('amount must be greater than zero');
  const fr = feeRateS ? parseFloat(feeRateS) : BTC_FEERATE;
  const p = await btcW.prepare(mnemonic, dest, sats, fr);
  const id = stash({ kind: 'btc', hex: p.hex, txid: p.txid });
  return {
    id,
    review: {
      network: 'Bitcoin testnet4',
      rows: [{ addr: dest, atoms: sats.toString(), hex: 'BTC' }],
      feeAssetHex: 'BTC',
      feeEst: String(p.feeSats ?? p.fee_sats ?? ''),
      vsize: Number(p.vsize || 0),
    },
  };
}

// Confirm a prepared send: sign (Sequentia) / broadcast, track own spends.
export async function confirmSend(id) {
  const e = prepared.get(id);
  if (!e) throw new Error('this review expired; rebuild the transaction');
  prepared.delete(id);
  if (e.kind === 'seq') {
    const txid = await withWollet(async () => {
      const gen = _walletGen;
      const signed = signer.sign(e.pset);
      const finalized = wollet.finalize(signed);
      const t = await client.broadcast(finalized);
      holdOwnTx(finalized, 'confirmSend', gen);
      return t;
    });
    sync().catch(() => {});
    return { txid: txid.toString(), chain: 'sequentia' };
  }
  if (e.kind === 'btc') {
    const txid = await btcW.broadcast(e.hex);
    sync().catch(() => {});
    return { txid: String(txid), chain: 'bitcoin' };
  }
  throw new Error('unknown prepared entry');
}
export function dropPrepared(id) { prepared.delete(id); }

// Send used by Lightning channel funding (no review modal — the LN flow shows
// its own progress). chain 'btc' | 'seq'.
export async function sendToAddress({ chain, asset, amount, address, expectedGen: optExpectedGen }, expectedGenArg = null) {
  const expectedGen = optExpectedGen != null ? optExpectedGen : expectedGenArg;
  if (expectedGen != null && _walletGen !== expectedGen) {
    throw new Error('Wallet changed while send was queued');
  }
  if (chain === 'btc') {
    if (!btcW) throw new Error('wallet is locked');
    const p = await btcW.prepare(mnemonic, address, BigInt(amount), BTC_FEERATE);
    if (expectedGen != null && _walletGen !== expectedGen) {
      throw new Error('Wallet changed while send was queued');
    }
    const txid = await btcW.broadcast(p.hex);
    return { txid: String(txid) };
  }
  const a = new Address(address);
  const assetId = new AssetId(asset);
  let b = network.txBuilder();
  b = a.isBlinded() ? b.addRecipient(a, BigInt(amount), assetId) : b.addExplicitRecipient(a, BigInt(amount), assetId);
  // Fee strictly IN the asset being moved (a wallet holding only this asset
  // must never need a different one; movability is gated on it being priced).
  b = applyFee(b, asset);
  return withWollet(async () => {
    if (expectedGen != null && _walletGen !== expectedGen) {
      throw new Error('Wallet changed while send was queued');
    }
    if (!wollet || !signer) throw new Error('wallet is locked');
    const gen = _walletGen;
    const pset = b.finish(wollet);
    const signed = signer.sign(pset);
    const finalized = wollet.finalize(signed);
    if (expectedGen != null && _walletGen !== expectedGen) {
      throw new Error('Wallet changed while send was queued');
    }
    const txid = await client.broadcast(finalized);
    holdOwnTx(finalized, 'sendToAddress', gen);
    return { txid: txid.toString() };
  });
}

// ---- maker credits ----
export function watchCredits(on) { creditsOn = !!on; }
export function creditWollet() {
  if (!creditW && signer) creditW = new Wollet(network, signer.covenantMakerDescriptor());
  return creditW;
}
// Moves `amount` of `asset` from the maker credits to the wallet's own transparent
// address, the fee paid in that asset from the credits.
export async function sweepCredit(asset, amount) {
  const cw = creditWollet();
  if (!cw) throw new Error('wallet is locked');
  const to = rawAddress(false);
  let b = network.txBuilder().addExplicitRecipient(to, BigInt(amount), new AssetId(asset));
  b = applyFee(b, asset);
  return withWollet(async () => {
    const gen = _walletGen;
    const pset = b.finish(cw);
    const signed = signer.sign(pset);
    const finalized = cw.finalize(signed);
    const txid = await client.broadcast(finalized);
    if (_walletGen === gen) {
      try {
        const tx = ownTx(finalized);
        if (creditW === cw) applyOwnTx(cw, tx, 'sweepCredit(credit)');
        if (wollet) applyOwnTx(wollet, tx, 'sweepCredit');
        noteOwnTx(tx);
      } catch (e) {
        console.warn('[engine] ownTx extract failed (sweepCredit):', (e && e.message) || e);
      }
    }
    return { txid: txid.toString() };
  });
}

// Whether the wallet holds Sequentia transaction `txid` (a close of its own channel that paid it).
export function hasSeqTx(txid) {
  if (!wollet) return false;
  try { return wollet.transactions().some((t) => t.txid().toString() === txid); } catch { return false; }
}

// Whether this wallet's reading of the Sequentia chain holds transaction `txid` (a board the leaf
// wallet made): undefined while there is no reading to ask.
export function seqTxHeld(txid) {
  if (!wollet) return undefined;
  try { return wollet.transactions().some((t) => t.txid().toString() === txid); } catch { return undefined; }
}

// ---- speeding up what waits (child pays for parent; vendor/speed-up.js) ----
// A transaction of the wallet's that waits for a block is sped up by a child spending its
// output to the wallet and paying for both. Sequentia: the kit's `cpfpOf`, its fee in the
// asset the stuck one paid in when it is priced, else in a priced asset the wallet holds
// (a second input). Bitcoin: a child built here from the wallet's own keys (BIP84, the
// shared address). Default mode does it by itself after two blocks (autoSpeedUp); developer
// mode asks for each (speedUp). Children are recorded, so History shows them as part of
// the payment they sped up.
const SPED_KEY = 'ext.sped';
async function spedState() { return (await stGet('local', SPED_KEY)) || { children: {}, seq: {}, btc: {} }; }
async function saveSped(s) { await stSet('local', SPED_KEY, s); }
export async function spedChildren() { return (await spedState()).children; }

function seqFeeOf(txid) {
  const t = wollet.transactions().find((x) => x.txid().toString() === txid);
  if (!t) throw new Error('This transaction is not in the wallet any more.');
  const tx = t.tx();
  for (const h of [POLICY_HEX, ...Object.keys(wollet.balance().toJSON())]) {
    try { const f = tx.fee(new AssetId(h)); if (f > 0n) return h; } catch {}
  }
  return null;
}
function priced(h) { try { return Number(A.feeRateFor(h)) > 0; } catch { return h === POLICY_HEX; } }

// A pool step's own transactions, by kind (stake-records.js recordTxids): 'record' (a join's or a
// move's), 'payment' (the payment a waiting record spends) and 'leave'. A record and a payment are
// never sped up here, by hand or by default mode, and their History rows say so: only a pool step
// changes a pool step. A waiting leave may be sped up like any payment.
let knownRecords = () => [];
export function setKnownRecords(fn) { knownRecords = fn; }   // the membership in force (src/staking.js)
const _recordTxCache = new Map();
let _recordTxCacheKey = null;
// The wallet's own transactions as the staking module reads them: [{ txid, hex, height }].
export function walletTxList() {
  const txs = [];
  if (!wollet) return txs;
  try { for (const t of wollet.transactions()) { try { txs.push({ txid: t.txid().toString(), hex: t.tx().toString(), height: t.height() ?? null }); } catch {} } } catch {}
  return txs;
}
export function stakeTxKinds() {
  if (!wollet || !signer) return new Map();
  let mine; try { mine = signer.stakerPublicKey(); } catch { return new Map(); }
  if (_recordTxCacheKey !== mine) { _recordTxCache.clear(); _recordTxCacheKey = mine; }
  const txs = walletTxList();
  let known = []; try { known = knownRecords() || []; } catch {}
  return recordTxids({ findDelegationRecords }, mine, txs, known, _recordTxCache);
}
// The transactions never sped up: a pool step's record or payment (not a leave).
export function stakeTxIds() {
  const out = new Set();
  for (const [txid, kind] of stakeTxKinds()) if (kind !== 'leave') out.add(txid);
  return out;
}
const isRecordTx = (txid) => stakeTxIds().has(txid);
export const RECORD_NOT_SPED = 'A step with a staking pool goes through, or the network drops it; it is not sped up.';

async function speedUpSeq(txid, targetKvb) {
  if (isRecordTx(txid)) throw new Error(RECORD_NOT_SPED);
  const paid = seqFeeOf(txid);
  const hex = paid && priced(paid) ? paid : Object.keys(wollet.balance().toJSON()).find(priced);
  if (!hex) throw new Error('The wallet holds no asset a producer prices, so this cannot be sped up.');
  return withWollet(async () => {
    const gen = _walletGen;
    const rate = wollet.cpfpSuggestedFeerate(new Txid(txid), targetKvb);
    let b = wollet.cpfpOf(new Txid(txid));
    b = hex === POLICY_HEX ? b.feeRate(rate) : b.feeRate(rate).feeAsset(new AssetId(hex), A.feeRateFor(hex));
    const finalized = wollet.finalize(signer.sign(b.finish(wollet)));
    const child = (await client.broadcast(finalized)).toString();
    holdOwnTx(finalized, 'speedUpSeq', gen);
    return { child, feeAsset: hex };
  });
}

function btcKey(internal, i) {
  const root = HDKey.fromMasterSeed(mnemonicToSeedSync(mnemonic));
  return root.derive(`m/84'/1'/0'/${internal ? 1 : 0}/${i}`);
}
async function speedUpBtc(txid, satPerVb, children) {
  // The chain from `txid` down the wallet's own children: the child spends the last that waits.
  const chain = [txid];
  for (let i = 0; i < 8; i++) { const next = Object.keys(children).find((c) => children[c] === chain[chain.length - 1]); if (!next) break; chain.push(next); }
  const infos = await Promise.all(chain.map((id) => fetch(`${T4_API}/tx/${id}`).then((r) => (r.ok ? r.json() : null)).catch(() => null)));
  if (!infos[0]) throw new Error('This transaction is not on the network any more.');
  if (infos[0].status && infos[0].status.confirmed) throw new Error('This transaction is in a block already.');
  let last = 0; for (let i = 1; i < infos.length; i++) if (infos[i] && !(infos[i].status && infos[i].status.confirmed)) last = i;
  const live = infos.slice(0, last + 1);
  const parentVsize = live.reduce((n, t) => n + Math.ceil(t.weight / 4), 0), parentFee = live.reduce((n, t) => n + (t.fee || 0), 0);
  const { externalNext, changeNext } = btcScanState;
  const keys = new Map();
  for (const internal of [false, true]) {
    const lim = (internal ? changeNext : externalNext) + GAP;
    for (let i = 0; i < lim; i++) { const k = btcKey(internal, i); keys.set(btc.p2wpkh(k.publicKey, btc.TEST_NETWORK).address, k); }
  }
  const utxos = [];
  for (const [addr, k] of keys) {
    let us = []; try { us = await fetch(`${T4_API}/address/${addr}/utxo`).then((r) => (r.ok ? r.json() : [])); } catch {}
    for (const u of us) utxos.push({ txid: u.txid, vout: u.vout, value: BigInt(u.value), confirmed: !!(u.status && u.status.confirmed), key: k });
  }
  const handles = utxos.filter((u) => u.txid === chain[last]);
  const extra = utxos.filter((u) => u.txid !== chain[last] && u.confirmed).sort((a, b) => (a.value < b.value ? 1 : a.value > b.value ? -1 : 0));
  const vsizeOf = (n) => Math.ceil(10.75 + 68 * n + 31);
  const plan = btcChildPlan({ handles, extra, parentVsize, parentFee, rate: Math.max(1, Number(satPerVb) || BTC_FEERATE), vsizeOf, dust: 294 });
  const tx = new btc.Transaction();
  for (const u of plan.inputs) {
    const p = btc.p2wpkh(u.key.publicKey, btc.TEST_NETWORK);
    tx.addInput({ txid: u.txid, index: u.vout, witnessUtxo: { script: p.script, amount: u.value }, sequence: 0xfffffffd });
  }
  tx.addOutputAddress(btcW.address(mnemonic, true, changeNext), plan.change, btc.TEST_NETWORK);
  for (const u of plan.inputs) tx.sign(u.key.privateKey);
  tx.finalize();
  const child = String(await btcW.broadcast(tx.hex));
  btcScanState = { ...btcScanState, changeNext: changeNext + 1 };
  return { child, of: chain[last], fee: String(plan.fee) };
}

// Developer mode: speed up one waiting transaction now.
export async function speedUp({ chain, txid, rate }) {
  if (!wollet) throw new Error('wallet is locked');
  const s = await spedState();
  const r = chain === 'btc' ? await speedUpBtc(txid, rate || 2 * BTC_FEERATE, s.children)
    : await speedUpSeq(txid, rate || 2 * DEFAULT_FEERATE);
  s.children[r.child] = r.of || txid;
  await saveSped(s);
  sync().catch(() => {});
  return r;
}

// Default mode: every transaction of the wallet's on either chain that has waited two blocks,
// at twice the default rate, doubled at each raise. Returns what it sped up.
export async function autoSpeedUp() {
  if (!wollet || !signer) return [];
  const s = await spedState(), done = [];
  let seqTip = 0; try { seqTip = wollet.tip().height(); } catch {}
  if (seqTip > 0) {
    const steps = stakeTxIds();
    const waiting = seqHistory(60).filter((t) => !t.height && !t.dropped && !s.children[t.txid] && t.type !== 'unknown' && !steps.has(t.txid)).map((t) => t.txid);
    for (const id of dueNow(s.seq, waiting, seqTip)) {
      try { const r = await speedUpSeq(id, raiseRate(DEFAULT_FEERATE, s.seq[id].raises)); s.children[r.child] = id; done.push({ chain: 'seq', txid: id, child: r.child }); }
      catch (e) { console.warn('[speed up]', id, (e && e.message) || e); }
      markRaised(s.seq, id, seqTip);
    }
  }
  let btcTip = 0; try { btcTip = Number(await fetch(`${T4_API}/blocks/tip/height`).then((r) => (r.ok ? r.text() : '0'))); } catch {}
  if (btcTip > 0) {
    const waiting = (await btcHistory(60).catch(() => [])).filter((t) => !t.height && !s.children[t.txid]).map((t) => t.txid);
    for (const id of dueNow(s.btc, waiting, btcTip)) {
      try { const r = await speedUpBtc(id, raiseRate(BTC_FEERATE, s.btc[id].raises), s.children); s.children[r.child] = r.of; done.push({ chain: 'btc', txid: id, child: r.child }); }
      catch (e) { console.warn('[speed up] BTC', id, (e && e.message) || e); }
      markRaised(s.btc, id, btcTip);
    }
  }
  await saveSped(s);
  return done;
}

// ---- histories ----
// Sequentia: classify from non-zero deltas (lwk reports "unknown" when the
// policy asset nets to zero, e.g. an asset send paying its fee in that asset).
export function seqHistory(limit = 60) {
  if (!wollet) throw new Error('wallet is locked');
  let txs;
  try { txs = wollet.transactions(); } catch { return []; }
  txs.sort((a, b) => (b.height() ?? 9e9) - (a.height() ?? 9e9));
  const out = [];
  const steps = stakeTxIds();
  for (const t of txs.slice(0, limit)) {
    const deltas = {};
    const raw = t.balance().toJSON();
    for (const [h, v] of Object.entries(raw)) deltas[h] = String(v);
    const nz = Object.entries(deltas).filter(([, v]) => BigInt(v) !== 0n);
    let type = t.txType();
    if (type === 'unknown' && nz.length) {
      type = nz.every(([, v]) => BigInt(v) < 0n) ? 'outgoing' : nz.every(([, v]) => BigInt(v) > 0n) ? 'incoming' : 'unknown';
    }
    const txid = t.txid().toString();
    // A pool step's transaction (or a payment one stands on): its row offers nothing, and says so.
    out.push({ txid, height: t.height() ?? null, timestamp: t.timestamp() ?? null, type, deltas, ...(steps.has(txid) ? { stakeStep: true } : {}) });
  }
  // Own sends the network no longer has, first, as History says them (`dropped`: why). One the
  // wallet still holds unconfirmed (the kit lets it go at the next scan that brings anything new) is
  // said dropped all the same; one in a block was not dropped after all.
  const inBlock = new Set(out.filter((r) => r.height != null).map((r) => r.txid));
  const isDropped = new Set(_dropped.map((d) => d.txid));
  const gone = _dropped.filter((d) => !inBlock.has(d.txid))
    .map((d) => ({ txid: d.txid, height: null, timestamp: Math.floor(Number(d.at) / 1000), type: d.type || 'outgoing', deltas: d.deltas || {}, dropped: d.why || 'gone' }));
  return [...gone, ...out.filter((r) => !(isDropped.has(r.txid) && r.height == null))].slice(0, limit);
}

// Bitcoin testnet4: esplora address txs over the scanned window, deduped,
// classified by net delta to the wallet.
export async function btcHistory(limit = 60) {
  if (!btcW) throw new Error('wallet is locked');
  const { externalNext, changeNext } = btcScanState;
  const lim = Math.max(externalNext + GAP, changeNext + GAP, GAP);
  const walletAddrs = new Set();
  for (const internal of [false, true]) for (let i = 0; i < lim; i++) walletAddrs.add(btcW.address(mnemonic, internal, i));
  const query = new Set();
  for (let i = 0; i < externalNext; i++) query.add(btcW.address(mnemonic, false, i));
  for (let i = 0; i < changeNext; i++) query.add(btcW.address(mnemonic, true, i));
  if (!query.size) return [];
  const seen = new Map();
  await Promise.all([...query].map(async (a) => {
    try {
      const txs = await fetch(`${T4_API}/address/${a}/txs`).then((r) => (r.ok ? r.json() : []));
      for (const t of (txs || [])) if (t && t.txid) seen.set(t.txid, t);
    } catch {}
  }));
  const txs = [...seen.values()];
  txs.sort((a, b) => (((b.status && b.status.block_height) ?? 9e9) - ((a.status && a.status.block_height) ?? 9e9)));
  const out = [];
  for (const t of txs.slice(0, limit)) {
    let inSum = 0n, outSum = 0n;
    for (const vin of (t.vin || [])) { const po = vin.prevout; if (po && walletAddrs.has(po.scriptpubkey_address)) inSum += BigInt(po.value || 0); }
    for (const vo of (t.vout || [])) { if (walletAddrs.has(vo.scriptpubkey_address)) outSum += BigInt(vo.value || 0); }
    const delta = outSum - inSum;
    out.push({
      txid: t.txid,
      height: (t.status && t.status.block_height) ?? null,
      timestamp: (t.status && t.status.block_time) ?? null,
      type: delta >= 0n ? 'incoming' : 'outgoing',
      deltas: { BTC: delta.toString() },
    });
  }
  return out;
}

// Unspent outputs, serialized for the website provider (the DEX composes
// swap PSETs from these and sends them back through signPset).
export function utxosSerialized() {
  if (!wollet) throw new Error('wallet is locked');
  const out = [];
  let utxos = [];
  try { utxos = wollet.utxos(); } catch { return out; }
  for (const u of utxos) {
    try {
      const op = u.outpoint();
      const sec = u.unblinded();
      out.push({
        txid: op.txid().toString(),
        vout: op.vout(),
        asset: sec.asset().toString(),
        value: String(sec.value()),
        scriptPubkey: u.scriptPubkey().toString(),
        address: (() => { try { return u.address().toString(); } catch { return null; } })(),
        height: u.height() ?? null,
      });
    } catch {}
  }
  return out;
}

// ---- restricted-asset trades (src/restricted-wallet.js) ----
// What the web wallet's restricted host reads of the wallet: its explicit coins with their place in
// the descriptor, the account key's origin, and the wallet library's signature over a PSET.
export function explicitCoins() {
  if (!wollet) throw new Error('wallet is locked');
  const out = [];
  for (const u of wollet.utxos()) {
    try {
      const sec = u.unblinded();
      if (sec.isExplicit && !sec.isExplicit()) continue;
      const op = u.outpoint();
      out.push({ txid: op.txid().toString(), vout: op.vout(), asset: sec.asset().toString(), value: String(sec.value()),
        scriptPubkey: u.scriptPubkey().toString(), chain: chainOf(u), index: u.wildcardIndex() });
    } catch {}
  }
  return out;
}
export function keyOrigin() {
  if (!signer) throw new Error('wallet is locked');
  const m = String(signer.keyoriginXpub(Bip.bip84())).match(/^\[([0-9a-f]{8})\/([^\]]*)\](\w+)$/);
  if (!m) throw new Error('the wallet names no account key origin');
  const path = m[2].split('/').map((x) => (/['h]$/.test(x) ? (parseInt(x, 10) + 0x80000000) >>> 0 : parseInt(x, 10)));
  const hd = HDKey.fromExtendedKey(m[3], { private: 0x04358394, public: 0x043587cf });
  return { fingerprint: m[1], path, pubkey: (c, i) => Array.from(hd.deriveChild(c).deriveChild(i).publicKey, (x) => x.toString(16).padStart(2, '0')).join('') };
}
// The signed, finalized transaction's hex. `check` is asked once the wallet is free, just before
// the signature. The caller checks that only the inputs it offered were signed.
export async function signRestrictedPset(psetB64, check) {
  return withWollet(() => {
    check();
    if (!signer || !wollet) throw new Error('wallet is locked');
    const p = new Pset(psetB64);
    try { p.addDetails(wollet); } catch {}
    return wollet.finalize(signer.sign(p)).extractTx().toString();
  });
}
export function enclaveDigest(hex, input, prevouts, leaf, control) {
  return enclaveSighash(hex, input, prevouts, leaf, control, network.genesisBlockHash());
}
export function scriptOfAddress(address) { return new Address(address).scriptPubkey().toString(); }
// Whether `address` is one of this wallet's receive addresses.
export function isOwnAddress(address) {
  try {
    const unconf = (a) => (a.toUnconfidential ? a.toUnconfidential() : a).toString();
    const want = unconf(new Address(address));
    const top = Math.max(unifiedNextUnused(), addrIndex ?? 0) + GAP;
    for (let i = 0; i <= top; i++) if (unconf(wollet.address(i).address()) === want) return true;
  } catch {}
  return false;
}

// ---- signing surfaces ----
// Sign a PSET the wallet itself built (a staking record's funding) and return it
// WITHOUT finalizing or broadcasting: the kit signs only the inputs that spend
// the wallet's own unspent coins, each as the wallet holds it, and the key
// origins it adds are taken back out afterwards.
// A PSET a site built never comes here: it goes through `signSitePset`, which
// signs only what its approval showed.
export async function signPset(psetB64) {
  if (!signer) throw new Error('wallet is locked');
  return withWollet(async () => {
    const pset = new Pset(psetB64);
    let signed;
    try {
      // Only the wallet's own unspent coins, each as the wallet holds it, with "all" (the kit's
      // Signer.signOwn).
      signed = kitWords(() => signer.signOwn(wollet, pset, []));
    } catch (e) {
      if (/No signature added/i.test(String(e && e.message))) {
        throw new Error('this wallet holds none of the inputs in that transaction');
      }
      throw e;
    }
    return stripBip32(signed.toString());
  });
}
// A join's planned payment to its staking address, signed on Confirm (src/staking.js): checked against
// the coins the kit may spend, then signed as signPset signs, finalized, and read back. With `free`,
// a join made again from its family's coins: those leave the replay for the check and the signing
// alone (withOwnTxsFreed). Answers { hex, txid, fee }; a coin no longer the wallet's throws
// `stepChanged` (nothing signed).
export async function signPlannedPayment(psetB64, inputs, free, stepChanged) {
  if (!signer) throw new Error('wallet is locked');
  return withWollet(() => withOwnTxsFreed(free, async () => {
    const have = new Set(spendableCoins().map((u) => { const o = u.outpoint(); return o.txid().toString() + ':' + o.vout(); }));
    if (!inputs.every((i) => have.has(i.txid + ':' + i.vout))) throw stepChanged();
    const signed = kitWords(() => signer.signOwn(wollet, new Pset(psetB64), []));
    const tx = wollet.finalize(new Pset(stripBip32(signed.toString()))).extractTx();
    let fee = null;
    try { fee = BigInt(tx.fee(network.policyAsset())); } catch {}
    return { hex: tx.toString(), txid: tx.txid().toString(), fee };
  }));
}
// What a site's PSET commits this wallet to, and its signature, are the kit's
// (`Wollet.signingScope`, `Signer.signScoped`): read from the transaction the
// signer will sign and from the wallet's own records, never from a field the
// site wrote beside it (src/psetscope.js turns the answer into words).
/** The kit's signing scope for a site's PSET (parsed JSON), or a refusal before any prompt. */
export function describeSitePset(psetB64, allowSighash) {
  if (!wollet) throw new Error('wallet is locked');
  let pset;
  try { pset = new Pset(String(psetB64)); } catch { throw new Error(UNREADABLE); }
  const scope = JSON.parse(wollet.signingScope(pset, allowList(allowSighash)));
  if (scope.refusal) throw new Error(refusalWords(scope.refusal));
  return scope;
}

/**
 * Sign a site's PSET as its approval showed it: the kit reads it again and signs
 * nothing unless it gives the digest shown. Returns the PSET signed, with no key
 * origin on it, not finalized.
 */
export async function signSitePset(psetB64, allowSighash, shownDigest) {
  if (!signer) throw new Error('wallet is locked');
  return withWollet(async () => {
    let pset;
    try { pset = new Pset(String(psetB64)); } catch { throw new Error(UNREADABLE); }
    return kitWords(() => signer.signScoped(wollet, pset, allowList(allowSighash), String(shownDigest || ''))).toString();
  });
}

// A kit refusal in the wallets' words (src/psetscope.js); any other error as it came.
function kitWords(f) {
  try { return f(); } catch (e) {
    const r = kitRefusal(e);
    throw new Error(r ? refusalWords(r) : String((e && e.message) || e));
  }
}

// The address an output's script pays, on this chain (the wallet's own address
// gives the human-readable part), or null when it is no address.
export function scriptAddress(scriptHex) {
  try {
    const hrp = String(currentAddress(false).address).split('1')[0];
    const net = { bech32: hrp, pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef };
    const bytes = Uint8Array.from(String(scriptHex).match(/../g) || [], (h) => parseInt(h, 16));
    return btc.Address(net).encode(btc.OutScript.decode(bytes));
  } catch { return null; }
}

export function signMessage(message, shown = currentAddress(false)) {
  validateMessage(message);
  if (!signer || !mnemonic) throw new Error('the wallet is locked');
  const node = HDKey.fromMasterSeed(mnemonicToSeedSync(mnemonic)).derive(`m/84'/1'/0'/0/${shown.index}`);
  const address = btc.p2wpkh(node.publicKey, btc.TEST_NETWORK).address;
  if (address !== shown.address) throw new Error('this wallet cannot sign for its address');
  return { address, signature: signClassicMessage(node.privateKey, message) };
}
export async function pignusBtcPubkey() {
  const phrase = await sessionMnemonic();
  if (!phrase) throw new Error('the wallet is locked');
  return xOnlyPubkey(_bsHex(pignusSecret(phrase)));
}
// A parent-chain address this wallet actually owns, for a site that has to
// name one in a script -- a cross-chain loan names where the collateral comes
// back to, and it is baked in before anything is funded. Handing back a raw key
// instead would produce an output the wallet cannot see or spend.
export function btcReceiveAddress(index = null) {
  if (!btcW) throw new Error('the wallet is locked');
  const i = index == null ? btcScanState.externalNext : Number(index);
  const address = btcW.address(mnemonic, false, i);
  return { address, index: i };
}
export async function pignusBtcSignTaproot(sighashHex) {
  if (!/^[0-9a-fA-F]{64}$/.test(String(sighashHex || '')))
    throw new Error('the sighash must be 32 bytes of hex');
  const phrase = await sessionMnemonic();
  if (!phrase) throw new Error('the wallet is locked');
  return signSchnorr(_bsHex(pignusSecret(phrase)), String(sighashHex).toLowerCase());
}
export async function pignusPrepareBtcFunding(address, amountSats) {
  if (!btcW) throw new Error('the wallet is locked');
  const p = await btcW.prepare(mnemonic, address, BigInt(amountSats), BTC_FEERATE);
  return { txid: String(p.txid), vout: p.vout ?? 0, hex: p.hex };
}
function _bsHex(b) { return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''); }
// The wallet's Sequentia staking identity: the key at m/2/0 that a stake is
// bonded to, and the only key that can ever unbond it. `signMessage` above
// signs with the receive address key, which is a different key and proves nothing about
// a stake -- so anything asking "do you own this stake" needs this one.
export function stakerPublicKey() {
  if (!signer) throw new Error('wallet is locked');
  if (typeof signer.stakerPublicKey !== 'function') {
    throw new Error('this wallet build has no Sequentia staking key');
  }
  return signer.stakerPublicKey();
}
export function signStakerMessage(message) {
  if (!signer) throw new Error('wallet is locked');
  if (typeof signer.signMessageWithStakerKey !== 'function') {
    throw new Error('this wallet build cannot sign with the staking key; update the extension');
  }
  return signer.signMessageWithStakerKey(message);
}
export async function broadcastRaw({ chain, hex, psetB64 }) {
  if (chain === 'bitcoin') return { txid: String(await btcW.broadcast(hex)) };
  if (psetB64) {
    return withWollet(async () => {
      if (!wollet) throw new Error('wallet is locked');
      const gen = _walletGen;
      const finalized = wollet.finalize(new Pset(psetB64));
      const txid = await client.broadcast(finalized);
      // Only hold and note transactions that actually spend at least one coin
      // belonging to the currently open wallet; foreign broadcasts cannot flood
      // the own-tx ring or inject phantom unconfirmed receipts.
      if (_walletGen === gen && wollet) {
        try {
          const tx = ownTx(finalized);
          if (spendsWalletCoin(wollet, tx)) {
            applyOwnTx(wollet, tx, 'broadcastRaw(pset)');
            noteOwnTx(tx);
          }
        } catch (e) {
          console.warn('[engine] ownTx extract failed (broadcastRaw(pset)):', (e && e.message) || e);
        }
      }
      return { txid: txid.toString() };
    });
  }
  // As hex (a site's transaction the wallet signed, a contract spend, a staking step): held like
  // any send. One that touches none of the wallet's coins changes nothing in it.
  return withWollet(async () => {
    if (!wollet) throw new Error('wallet is locked');
    const gen = _walletGen;
    const tx = new Transaction(hex);
    const txid = await client.broadcastTx(tx);
    if (_walletGen === gen && wollet && spendsWalletCoin(wollet, tx)) {
      applyOwnTx(wollet, tx, 'broadcastRaw(hex)');
      noteOwnTx(tx);
    }
    return { txid: txid.toString() };
  });
}

/// A transaction of this wallet's own, signed and finalized here and sent later
/// as hex (a join's payment to the staking key, sent once the join is stored):
/// applied to the wallet when it is sent, as a PSET broadcast is, so the next
/// build does not choose the coins it spent.
export async function broadcastOwnHex(hex) {
  return withWollet(async () => ({ txid: (await broadcastOwn(new Transaction(hex))).toString() }));
}

// ---- misc accessors for other modules ----
export function getSigner() { return signer; }
export function getWollet() { return wollet; }
export function getNetwork() { return network; }
export function getClient() { return client; }
export function getWalletGen() { return _walletGen; }
export function getRebuildCount() { return _rebuildCount; }
export function ownTxRingSize() { return _ownTxRing.length; }
export function fmt(atoms, hex) { return fmtAtoms(atoms, A.assetMeta(hex).precision || 0); }
