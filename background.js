import { walletReady, walletGeneration, invalidateWallet, walletGuard, checkWallet } from './src/wallet-lifecycle.js';
import { clearPaidRoomReceipts } from './src/paid-room.js';
// Background service worker: owns the wallet engine and routes every message.
//
// Three kinds of clients talk to it:
//  - the popup + approval pages (scope 'ui'), which also hold a long-lived
//    Port while open so the worker (and the wasm engine) stays warm;
//  - content scripts relaying website provider requests (scope 'dapp');
//  - chrome.alarms (auto-lock).
//
// All amounts cross this boundary as strings (BigInt does not survive
// extension messaging).

import { hydrateShim } from './src/shim.js';
import * as engine from './src/engine.js';
import * as A from './src/assets.js';
import { STAKE_WORDS } from './vendor/stake-words.js';
import * as openamp from './src/openamp.js';
import * as staking from './src/staking.js';
import * as stakeRecordsLib from './vendor/stake-records.js';
import * as ln from './src/ln.js';
import * as dex from './src/dex.js';
import * as rewards from './src/rewards.js';
import { attributeStakingRewards, planRewardBatches, decideRewardConversion,
         sequentiaCoinbaseMaturity } from './pkg/lwk_wasm.js';
import { btc as btcLib } from './vendor/btc.js';
import * as perms from './src/permissions.js';
import * as router from './src/provider-router.js';
import { dappOriginFromSender } from './src/origin.js';
import * as leaves from './src/leaves.js';
import * as dm from './src/default-mode.js';
import * as lnToArk from './src/ln-to-ark.js';
import { hiddenAssets, setHidden } from './src/hidden.js';
import { issuerAssets } from './src/leaf-profiles.js';
import * as leafTrade from './src/leaf-trade.js';
import * as siteTrade from './src/site-trade.js';
import * as leafResting from './src/leaf-resting.js';
import * as market from './src/market.js';
import { takeRecords, updateTake } from './src/leaf-orders.js';
import { MODE_WORDS, walletTag as walletTagNow } from './src/mode.js';
import { createErrorLog, refusal as reportRefusal } from './vendor/problem-report.js';

// The service worker's recent errors, scrubbed, for Report a problem (popup).
const workerErrors = createErrorLog();
workerErrors.install(self, console);
import {
  vaultExists, vaultCreate, vaultUnlock, vaultLock, vaultDestroy, sessionMnemonic,
  armAutoLock, touchAutoLock,
} from './src/vault.js';
import { stGet, stSet, stDel, parseAtoms } from './src/util.js';
import * as lnCache from './src/ln-sum-cache.js';
import { vestingFor, vestingAtoms, vestingAssets } from './vendor/default-arca.js';
import { tagOf } from './src/mode.js';
import { EXPLORER_TX, EXPLORER_T4_TX, BASE } from './src/config.js';
import { makeConductor, answerWire, TRADES_ALARM, TRADES_ALARM_MINUTES } from './src/bg-trades.js';
import { ensureOffscreen, offscreenUp } from './src/offscreen-doc.js';
import { walletStopped, isWalletStopped } from './src/wallet-stopped.js';
import { feeMarginAtoms } from './vendor/confidential-pay.js';
import { openCourierSession } from './vendor/xcourier.js';
import * as wasmMod from './pkg/lwk_wasm.js';
import { openampComputeAid } from './pkg/lwk_wasm.js';
import { setSeqobBase } from './vendor/seqob.js';
import { makeRestrictedWallet, isCosigned } from './src/restricted-wallet.js';
import { makeOnchainWallet } from './src/onchain-wallet.js';

// ---- crash breadcrumbs: record the worker's last breath so a death mid-
// operation is diagnosable from the next boot (read via the debug method).
self.addEventListener('error', (e) => {
  stSet('local', 'ext.lastError', { at: Date.now(), msg: String(e.message || e), src: String(e.filename || ''), line: e.lineno || 0 }).catch(() => {});
});
self.addEventListener('unhandledrejection', (e) => {
  stSet('local', 'ext.lastError', { at: Date.now(), msg: 'unhandledrejection: ' + String((e.reason && e.reason.message) || e.reason) }).catch(() => {});
});
const bootAt = Date.now();
let hbTimer = null;
let hbStage = 'boot';
export function heartbeat(stage) {
  if (stage) hbStage = stage;
  stSet('local', 'ext.heartbeat', { at: Date.now(), bootAt, aliveSecs: Math.round((Date.now() - bootAt) / 1000), stage: hbStage }).catch(() => {});
  if (!hbTimer) hbTimer = setInterval(() => heartbeat(), 5000);
}
heartbeat('boot');

// An approval's tab closed by hand, before a decision: the request is refused, as a rejection is
// (src/approvals.js approvalTabClosed).
try { chrome.tabs.onRemoved.addListener((tabId) => { router.approvalTabClosed(tabId); }); } catch { /* no tabs API in this context */ }

// ---- dapp event ports (content scripts subscribe after connect) ----
const dappPorts = new Map();   // origin -> Set<Port>
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'seq-dapp') {
    const origin = dappOriginFromSender(port.sender);
    if (!origin) {
      try { port.disconnect(); } catch {}
      return;
    }
    if (!dappPorts.has(origin)) dappPorts.set(origin, new Set());
    dappPorts.get(origin).add(port);
    // Long-lived request channel: sendMessage response callbacks die at
    // Chrome's ~5-minute cap, which killed multi-minute swaps mid-flight.
    // Port messages have no such cap; the content script prefers this path.
    port.onMessage.addListener((m) => {
      if (m && m.__ping) { try { port.postMessage({ __pong: 1 }); } catch {} return; }
      if (!m || m.__req == null) return;
      (async () => {
        try {
          const result = await router.handleDappRequest(origin, m.method, m.params || {});
          try { port.postMessage({ __res: m.__req, ok: true, result }); } catch {}
        } catch (e) {
          const code = router.publicErrorCode && router.publicErrorCode(e);
          try { port.postMessage({ __res: m.__req, ok: false, error: String((e && e.message) ?? e), ...(code ? { code } : {}) }); } catch {}
        }
      })();
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      const s = dappPorts.get(origin);
      if (s) { s.delete(port); if (!s.size) dappPorts.delete(origin); }
      // The site's last port gone (its tabs closed or navigated away): what it waits approval for
      // is refused, and lets go of whatever it held (src/approvals.js originGone).
      if (!dappPorts.has(origin)) router.originGone(origin);
    });
  }
  // 'seq-ui' ports keep the service worker alive while the popup is open; no messages flow
  // over them. While one is open the leaf host reads the wallet's channels fast.
  if (port.name === 'seq-ui') {
    if (!port.sender || port.sender.id !== chrome.runtime.id || (port.sender.url && !port.sender.url.startsWith('chrome-extension://'))) {
      try { port.disconnect(); } catch {}
      return;
    }
    uiPorts++;
    leaves.tellInUse(true).catch(() => {});
    // The popup closed: its trades are followed from here on (src/bg-trades.js), at once.
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      uiPorts = Math.max(0, uiPorts - 1);
      if (!uiPorts) { leaves.tellInUse(false).catch(() => {}); bgTrades.kick('popup-closed'); }
    });
  }
});
let uiPorts = 0;
leaves.setInUseSource(() => uiPorts > 0);

// ---- the popup's trades, followed while the popup is closed (src/bg-trades.js, offscreen-trades.js) ----
// The wallet open in the engine now, by its tag, and only while it is the one kept as last opened:
// none while the engine is closed (a lock, a wallet being made or removed).
let openTagOf = { w: null, tag: null };
async function openWalletTag() {
  const w = engine.getWollet();
  if (!w) return null;
  if (openTagOf.w !== w) { let t = null; try { t = tagOf(w.descriptor().toString()); } catch {} openTagOf = { w, tag: t }; }
  const kept = await walletTagNow();
  return openTagOf.tag && openTagOf.tag === kept ? kept : null;
}
// The default composer's restricted-asset trades (src/restricted-wallet.js): the wallet's coins,
// keys, rates and leaf wallet behind the web wallet's restricted host.
const restrictedMeta = (hex) => {
  const m = A.assetMeta(hex), a = openamp.assets()[hex];
  const named = m.unnamed && a && a.ticker;
  return { ticker: named ? a.ticker : m.ticker, precision: named ? (a.precision || 0) : m.precision, domain: A.assetDomain(hex) };
};
const restrictedAsk = makeRestrictedWallet({
  // The account id only when it is the key's: a registration under way can hold one wallet's key
  // beside another's id.
  identity: () => {
    const xonly = openamp.xonly(), aid = openamp.aid();
    return { xonly, aid: aid && xonly && openampComputeAid([xonly]) === aid ? aid : '' };
  },
  ownKey: () => engine.getSigner()?.openampXonlyPubkey() || '',
  assets: () => openamp.assets(),
  balance: (id) => openamp.balancesMap()[id],
  refreshBalances: () => openamp.refreshBalances(),
  coins: () => engine.explicitCoins(),
  keyOrigin: () => engine.keyOrigin(),
  signPset: (b64, check) => engine.signRestrictedPset(b64, check),
  enclaveSighash: (...a) => engine.enclaveDigest(...a),
  signDigest: (d) => engine.getSigner().openampSignSighash(d),
  receiveScript: () => engine.scriptOfAddress(engine.currentAddress(false).address),
  scriptOf: (a) => engine.scriptOfAddress(a),
  isOwnAddress: (a) => engine.isOwnAddress(a),
  freshAddress: () => engine.freshAddress(),
  onchain: async (hex, guard) => await leaves.onchainLess(hex, engine.availableFor(hex), engine.seqTxHeld, { guard }),
  held: async (guard) => (await engine.balances(guard)).seq,
  sync: () => engine.syncFresh(),
  meta: restrictedMeta,
  feeRate: (hex) => A.feeRateFor(hex),
  leaf: (command, args, guard) => leaves.runUser(command, args, { person: true, guard }),
  leafSum: () => leaves.leafSum(),
  chainFacts: async () => await leaves.chainFacts({ tag: await walletTagNow(), generation: walletGeneration() }),
  quietUntil: (until) => leaves.hostOp('defaults', { on: true, quietUntil: until }),
  isDefault: () => dm.isDefault(),
  // The relay holding the offers the composer lists (set in the same turn the socket is opened).
  courier: (offer, atoms) => { setSeqobBase(BASE + '/seqob'); return openCourierSession(offer, atoms, ''); },
});
// The enclave identity of the wallet open now, registered, with its restricted assets and
// balances read: again when the one kept is another wallet's or none yet.
async function openampForWallet() {
  const key = engine.getSigner()?.openampXonlyPubkey() || '';
  if (openamp.aid() && openamp.xonly() === key) return true;
  if (!key || !(await openamp.oampInit())) return false;
  await openamp.refreshBalances().catch(() => {});
  return true;
}
// One request for the wallet `guard` names, its enclave identity registered first.
async function restrictedFor(method, params, guard) {
  const live = () => guard() && !!engine.getWollet();
  if (!(await sessionMnemonic())) throw walletStopped();
  await engine.ensureOpen(guard);
  if (!(await openampForWallet())) throw new Error('the OpenAMP policy server is unreachable; try again');
  return await restrictedAsk(String(method), params, live);
}

// The default composer's on-chain covenant fills (src/onchain-wallet.js): explicit
// on-chain coins, fee rates, and covenant FILL signing/broadcasting in the service worker.
const onchainAsk = makeOnchainWallet({
  wasm: wasmMod,
  wollet: () => engine.getWollet(),
  network: () => engine.getNetwork(),
  mnemonic: () => engine.getMnemonic(),
  receiveAddress: () => engine.rawAddress(false).toString(),
  withWollet: (fn) => engine.withWollet(fn),
  holdOwnTx: (tx, where, gen) => engine.holdOwnTx(tx, where, gen),
  walletGen: () => engine.getWalletGen(),
  walletKey: () => engine.getSigner()?.openampXonlyPubkey() || '',
  sync: () => engine.syncFresh(),
  onchainLess: async (hex, atoms, guard) => await leaves.onchainLess(hex, atoms, engine.seqTxHeld, { guard }),
  frozenOnchain: async (hex) => BigInt((((await leaves.leafSum().catch(() => null)) || {}).onchainFrozen || {})[hex] || 0),
  feeRate: (hex) => A.feeRateFor(hex),
});
async function onchainFor(method, params, guard) {
  const live = () => guard() && !!engine.getWollet();
  if (!(await sessionMnemonic())) throw walletStopped();
  await engine.ensureOpen(guard);
  return await onchainAsk(String(method), params, live);
}
siteTrade.setOnchain(onchainFor);

const bgTrades = makeConductor({
  unlocked: async () => { await walletReady; return !!(await sessionMnemonic()); },
  walletTag: () => openWalletTag(),
  operator: () => leaves.config(),
  pass: async (wallet) => {
    await ensureOffscreen();
    const r = await chrome.runtime.sendMessage({ scope: 'utrade', op: 'pass', wallet });
    if (!r || !r.ok) throw new Error((r && r.error) || 'the offscreen document did not answer');
    return r.value;
  },
  tellStop: async () => { if (await offscreenUp()) await chrome.runtime.sendMessage({ scope: 'utrade', op: 'stop' }); },
  restricted: async (method, params, o) => {
    const generation = walletGeneration();
    if (o.tag !== await walletTagNow()) throw walletStopped();
    return await restrictedFor(method, params, walletGuard(generation, o.guard));
  },
  onchain: async (method, params, o) => {
    const generation = walletGeneration();
    if (o.tag !== await walletTagNow()) throw walletStopped();
    return await onchainFor(method, params, walletGuard(generation, o.guard));
  },
  // A pass's reads are the wallet's own work, in line with the upkeep (never a person's).
  leaf: (command, args, o) => leaves.runUser(command, args, { person: false, tag: o.tag, guard: o.guard }),
  ark: (method, args, o) => dm.arkLightning(method, args, o),
  // What the composer reads from the popup's figures: what the wallet holds of each asset, what
  // vests later, the prices, and whether the Bitcoin ark is open.
  context: async (assets) => {
    const prices = {};
    for (const h of assets) {
      if (h === 'BTC') prices.BTC = { precision: 8, price: A.unitPrice('BTC') };
      else if (/^[0-9a-f]{64}$/.test(h)) { const m = A.assetMeta(h); prices[h] = { precision: m.precision, price: A.unitPrice(h) }; }
    }
    let held = {};
    try { if (await engine.ensureOpen()) { const b = await engine.balances(); held = (await siteTrade.figures({ seq: b.seq, btc: b.btc }, false)).total || {}; } } catch {}
    const sum = await leaves.leafSum().catch(() => null);
    // The restricted assets and what the wallet holds of each at its enclave.
    const restricted = {};
    for (const [id, a] of Object.entries(await openampForWallet().catch(() => false) ? openamp.assets() : {})) {
      if (!isCosigned(a)) continue;
      const m = restrictedMeta(id);
      restricted[id] = { ticker: m.ticker, precision: m.precision, enforcement: a.enforcement };
      held[id] = String(openamp.balancesMap()[id] || 0);
    }
    return { ark: await dm.arkIsOpen(), held, vesting: sum && Array.isArray(sum.vesting) ? sum.vesting : [], prices, restricted };
  },
  btcAtAddress: () => dm.btcAtAddress(),
  btcMove: (sats, scope) => dm.boardBtcFor(sats, scope),
  invalidate: invalidateWallet,
  alarm: (on) => { if (on) chrome.alarms.create(TRADES_ALARM, { periodInMinutes: TRADES_ALARM_MINUTES }); else chrome.alarms.clear(TRADES_ALARM).catch(() => {}); },
  prepare: () => { leaves.hostOp('syncSoon').catch(() => {}); },
  // A trade the background moved on: an open popup of that wallet reads it again.
  changed: (tag) => { chrome.runtime.sendMessage({ scope: 'ui-event', event: 'trades-changed', tag }).catch(() => {}); },
  popupOpen: () => uiPorts > 0,
  token: () => crypto.randomUUID(),
  log: (...a) => console.info(...a),
});
try {
  chrome.alarms.onAlarm.addListener((a) => { if (a && a.name === TRADES_ALARM) bgTrades.kick('alarm'); });
} catch { /* alarms unavailable in this context */ }

function emitToOrigin(origin, event, data) {
  const s = dappPorts.get(origin);
  if (!s) return;
  for (const p of s) { try { p.postMessage({ event, data }); } catch {} }
}
// Every page that calls window.sequentia holds a port, connected or not, so an
// event goes only to the origins the user connected: a trade's progress is
// nothing an unconnected page may read.
function emitToAll(event, data) {
  perms.sites().then((sites) => {
    const connected = new Set(Object.keys(sites || {}));
    for (const origin of dappPorts.keys()) if (connected.has(origin)) emitToOrigin(origin, event, data);
  }).catch(() => {});
}

// Events that must reach a page whether or not this worker has been asleep since the
// page subscribed: through every tab's content script, which passes an event on only
// to a page of one of `origins` (null: any page). The ports above die with the worker;
// tab messages do not depend on them, and need no "tabs" permission.
async function emitToTabs(event, data, origins) {
  let tabs = [];
  try { tabs = await chrome.tabs.query({}); } catch { return; }
  const msg = { scope: 'dapp-event', event, data, origins: origins || null };
  for (const t of tabs) {
    if (t.id == null) continue;
    chrome.tabs.sendMessage(t.id, msg).catch(() => {});
  }
}
async function emitToConnected(event, data) {
  const origins = Object.keys((await perms.sites()) || {});
  if (origins.length) await emitToTabs(event, data, origins);
}

// ---- LN + DEX progress relayed to whichever UI page is listening ----
ln.setProgressSink((text) => {
  chrome.runtime.sendMessage({ scope: 'ui-event', event: 'ln-progress', text }).catch(() => {});
});
dex.setProgressSink((text) => {
  heartbeat(text);
  chrome.runtime.sendMessage({ scope: 'ui-event', event: 'ln-progress', text }).catch(() => {});
  emitToAll('dexProgress', { text });
});

// ---- unlock lifecycle ----
async function afterUnlock() {
  await engine.ensureOpen();
  await armAutoLock();
  // The wallet open: its trades are followed from here (src/bg-trades.js), and once more when its
  // leaf wallet runs.
  bgTrades.kick('unlock');
  // Non-blocking warm-up: registry, prices, fee rates, OpenAMP identity,
  // pending Lightning move resume, first sync.
  (async () => {
    await Promise.allSettled([A.loadRegistry(), A.loadPrices(), A.fetchFeeRates()]);
    await Promise.allSettled([openamp.oampInit()]);
    await Promise.allSettled([openamp.refreshBalances(), engine.sync()]);
    market.progressOrders().catch(() => {});
    ln.resumePendingMove().catch(() => {});
    // The leaf wallet (developer mode, an operator joined): opened in the offscreen
    // document, which syncs it on the library's schedule from here on.
    // Default mode: join the pinned operator when this wallet has joined none, and open the
    // Bitcoin ark wallet of this phrase (src/default-mode.js).
    dm.ensureArk().then(() => dm.boardBtcSoon()).catch((e) => console.warn('[btc ark]', (e && e.message) ?? e));
    await dm.autoJoin().catch(() => {});
    leaves.ensureRunning().then(() => dm.syncDefaults()).then(() => resumeLeafTrades()).catch((e) => console.warn('[leaves] could not start:', (e && e.message) ?? e))
      .finally(() => bgTrades.kick('unlock'));
  })().catch(() => {});
}

async function doLock() {
  // First, before anything awaits: no trade of this wallet is followed, signed or handed over in the
  // background from this moment (src/bg-trades.js).
  bgTrades.stop('lock');
  // The enclave identity, deposit and balance reads and verified contracts of this wallet go with
  // the lock, before anything awaits: nothing of them is readable by whoever unlocks next.
  openamp.resetOpenamp();
  lnCache.invalidate();
  await vaultLock();
  lnCache.invalidate();
  // No review outlives the lock: a confirm after it sends nothing.
  staking.dropAllReviews();
  engine.closeWallet();
  openamp.resetOpenamp();
  await leaves.stop();
  await dm.stopArk();
  emitToAll('accountsChanged', { accounts: [] });
  chrome.runtime.sendMessage({ scope: 'ui-event', event: 'locked' }).catch(() => {});
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'autolock') doLock().catch(() => {});
});

// Rebuild engine state silently if the worker restarted while unlocked — but
// do NOT rerun the heavy warm-up (full scan + cache-base scan): the worker
// cold-starts constantly, and a scan's synchronous wasm stretches starve the
// event loop enough to stall a concurrent Noise handshake past the hosted
// node's act-three deadline (seen live: the LN device signer could never
// attach right after a cold start). Requests pull their own freshness via
// syncIfStale; only a pending Lightning move (fund safety) resumes eagerly.
(async () => {
  if (await sessionMnemonic()) {
    const open = await engine.ensureOpen().catch(() => false);
    // The wallet open again in this service worker: its trades are followed from where their
    // records left them (src/bg-trades.js), and once more when its leaf wallet runs.
    if (open) bgTrades.kick('boot');
    // The restricted assets the popup lists and trades, read again in this service worker.
    if (open) openampForWallet().catch(() => {});
    if (await ln.pendingMove()) ln.resumePendingMove().catch(() => {});
    dm.ensureArk().catch(() => {});
    dm.autoJoin().then(() => leaves.ensureRunning()).then(() => dm.syncDefaults()).then(() => resumeLeafTrades()).catch(() => {})
      .finally(() => { if (open) bgTrades.kick('boot'); });
  } else {
    markTakesWaiting().catch(() => {});
    // Locked: a follower the offscreen document kept from before lets its engine go.
    bgTrades.stop('locked');
  }
})();

// Takes and orders made from leaves carry on by themselves once the leaf wallet runs:
// the host is told which takes to sync for, and each order that rests is listed.
async function resumeLeafTrades() {
  badgeTakes(false);
  await leafTrade.watchTakes().catch((e) => console.warn('[leaves] takes not watched:', (e && e.message) ?? e));
  await leafTrade.progressOrders().catch(() => {});
  await leafResting.progressResting().catch(() => {});
}

// A take whose forfeits the wallet has not handed over needs the wallet unlocked within
// the operator's window; while the wallet is locked the toolbar says so.
async function markTakesWaiting() {
  const recs = await takeRecords().catch(() => []);
  const open = recs.filter((r) => !r.done);
  if (open.length) badgeTakes(true);
}
function badgeTakes(on) {
  try {
    chrome.action.setBadgeText({ text: on ? '!' : '' });
    if (on) chrome.action.setTitle({ title: 'A take from your leaves waits: unlock the wallet so it can hand over its forfeits in time' });
    else chrome.action.setTitle({ title: chrome.runtime.getManifest().action?.default_title || 'Sequentia wallet' });
  } catch { /* no toolbar action in this context */ }
}

// A resting order a site placed is listed once its funding is in a block, and its
// maker credits move into the wallet's own coins: once a minute while unlocked, with no
// window open.
try {
  chrome.alarms.create('marketOrders', { periodInMinutes: 1 });
  chrome.alarms.onAlarm.addListener((a) => {
    if (a && a.name === 'marketOrders') {
      engine.ensureOpen().then((up) => (up ? market.progressOrders() : null)).catch(() => {});
    }
  });
} catch { /* alarms unavailable in this context */ }

// The leaf wallet lives in the offscreen document, which a browser can close (a
// crash, a memory purge). Once a minute, while the wallet is unlocked in developer
// mode with an operator joined, make sure it is open; the alarm outlives this worker.
try {
  chrome.alarms.create('leafHost', { periodInMinutes: 1 });
  chrome.alarms.onAlarm.addListener((a) => {
    if (a && a.name === 'leafHost') {
      dm.autoJoin().then(() => leaves.ensureRunning()).then((up) => (up ? dm.syncDefaults().then(() => resumeLeafTrades()) : null)).catch(() => {});
      sessionMnemonic().then((m) => (m ? dm.ensureArk().then(() => dm.nameEnsure()).then(() => dm.boardBtcSoon()).then(() => dm.moveDownSoon()) : null)).catch(() => {});
      // A wallet made before default mode held its coins in the Ark: what its own channels hold
      // moves there by itself (src/ln-to-ark.js).
      lnToArk.tick().catch((e) => console.warn('[ln to ark]', e && e.message));
      // Default mode speeds up, by itself, what has waited two blocks on either chain.
      sessionMnemonic().then(async (m) => {
        if (!m || (await leaves.mode()) === 'developer') return;
        await engine.ensureOpen();
        const done = await engine.autoSpeedUp();
        if (done.length) console.info('[speed up]', JSON.stringify(done));
      }).catch((e) => console.warn('[speed up]', e && e.message));
    }
  });
} catch { /* alarms unavailable in this context */ }

// The leaf wallet's `care` looks for claims under the kit wallet's receive keys.
leaves.setReceiveIndexSource(() => engine.receiveIndex());

// ---- overview composition for the popup ----
// The Lightning summary's one cache, bound to the wallet it was read for (src/ln-sum-cache.js).
const lnIo = { get: (k) => stGet('local', k), set: (k, v) => stSet('local', k, v), del: (k) => stDel('local', k) };
// After a swap settles the channels have moved: read them again, off the swap's path.
// A wallet is open and unlocked now: `walletTagNow` is the last-opened tag and survives the lock.
const lnWalletOpen = async () => !!engine.getWollet() && !!(await sessionMnemonic().catch(() => null));
async function refreshLnAfterSwap(job) {
  const rec = (await stGet('local', 'ext.olnjob.' + job).catch(() => null)) || null;
  if (!rec || !rec.done || !rec.ok) return;
  if (!engine.getWollet()) return;   // locked or removed: nothing to read for
  const bal = await engine.balances();
  await lnCache.refresh({ io: lnIo, summarize: () => ln.summary(Object.keys(bal.seq)), tagNow: walletTagNow, isOpen: lnWalletOpen });
}
async function overview({ withLn = false } = {}) {
  await walletReady;
  const generation = walletGeneration();
  await engine.ensureOpen();
  // Keep display data fresh without the unlock-time warm-up: refresh prices,
  // fee rates, and the registry in the background when they have gone stale.
  if (A.pricesStale()) {
    A.loadPrices().catch(() => {});
    A.fetchFeeRates().catch(() => {});
    A.loadRegistry().catch(() => {});
  }
  const settings = (await stGet('local', 'ext.settings')) || {};
  const ref = settings.refCcy || 'USD';
  const bal = await engine.balances();
  const heldSeq = Object.keys(bal.seq).filter((h) => BigInt(bal.seq[h] || 0) > 0n);
  // The cached Lightning summary blends into EVERY overview: withLn only
  // decides whether a LIVE refresh may run, never whether Lightning exists.
  // (The popup's fast first paint uses withLn:false — without the cache there
  // it rendered NO LN rows, so LN balances vanished on every popup open and
  // crawled back seconds later.) storage.local survives worker restarts and
  // extension reloads; a failed live read keeps serving the cache.
  const lnTag = await walletTagNow();
  const lnCached = await lnCache.readCache(lnIo.get, lnTag);
  let lnSum = lnCached ? lnCached.v : { deployed: false, perKind: {} };
  if (withLn && (!lnCached || Date.now() - lnCached.at >= lnCache.MAX_AGE_MS)) {
    try {
      lnSum = (await lnCache.refresh({ io: lnIo, summarize: () => ln.summary(Object.keys(bal.seq)), tagNow: walletTagNow, isOpen: lnWalletOpen })) || lnSum;
    } catch { /* keep the cache */ }
  }

  // Leaves count in each asset's figure and in the headline in both modes; developer
  // mode also shows the split by rail. The figure is the leaf wallet's balance as its
  // host last reported it (every state the library counts).
  const walletMode = await leaves.mode();
  const leafKept = (await leaves.leafSum().catch(() => null)) || {};
  const leafPer = leafKept.perAsset || {};
  // What of each asset its issuer has frozen for this wallet, as the leaf wallet reads it
  // (a supervised asset's leaves and the coins they landed): said under the figure in
  // both modes.
  const frozenPer = leafKept.frozen || {};
  // What is held but cannot be spent yet ("arriving"): the tree's, and BTC's on the ark.
  const arrivingPer = { ...(leafKept.arriving || {}) };
  // Of it, what a Bitcoin reorganisation took back out of the chain, being redone: said apart.
  const redoingPer = leafKept.redoing || {};
  // What was moved out to keep it safe while the wallet was away, until it is put back: said apart.
  const keptSafePer = leafKept.keptSafe || {};
  // What vests later (a vesting allocation): part of the figure and the headline in both modes,
  // one line per date under it, never in what can be spent.
  const vestLots = Array.isArray(leafKept.vesting) ? leafKept.vesting : [];
  // BTC on the Bitcoin ark counts in BTC's one figure, in both modes.
  const arkKept = (await dm.arkSum().catch(() => null)) || null;
  const arkAtoms = arkKept ? BigInt(arkKept.total || 0) : 0n;
  if (arkKept && BigInt(arkKept.arriving || 0) > 0n) arrivingPer.BTC = String(arkKept.arriving);
  // The Sequence token at the wallet's staking key (each stake still the holder's, under
  // either lock, and the delegation record) counts in its figure and the headline, in
  // both modes. The fast first paint uses what was last read; the second pass reads the
  // chain again when that is older than five minutes.
  const policy = engine.getPolicyHex();
  const stakedNow = await staking.stakedSum({ maxAgeMs: withLn ? 5 * 60_000 : Infinity }).catch(() => null);
  const stakedAtoms = stakedNow ? BigInt(stakedNow.atoms) : 0n;

  const rows = [];
  lnToArk.setTag(await walletTagNow());
  const push = (key, onchainAtoms, alwaysShow) => {
    const lnEntry = lnSum.perKind[key];
    // What is on its way from the wallet's own channel to the Ark stays in the figure.
    const lnRead = lnEntry ? BigInt(lnEntry.units) : 0n;
    const lnAtoms = walletMode === 'user' ? lnToArk.channelPart(key, lnRead) : lnRead;
    const moving = walletMode === 'user' ? (lnToArk.moving(key) || 0n) : 0n;
    const leafAtoms = BigInt(leafPer[key] || 0);
    const staked = key === policy ? stakedAtoms : 0n;
    const ark = key === 'BTC' ? arkAtoms : 0n;
    const vest = key === 'BTC' || key.startsWith('oamp:') ? 0n : vestingAtoms(vestLots, key);
    const total = BigInt(onchainAtoms) + lnAtoms + leafAtoms + staked + ark + vest;
    if (!alwaysShow && total <= 0n) return;
    const m = A.assetMeta(key);
    rows.push({
      key,
      ticker: m.ticker, name: m.name, precision: m.precision,
      onchain: String(onchainAtoms), ln: lnAtoms.toString(), lnChannels: lnEntry ? lnEntry.channels : 0,
      leaves: key === 'BTC' ? null : leafAtoms.toString(),
      staked: staked.toString(),
      ark: ark.toString(),
      exitNote: key === 'BTC' && arkKept ? (arkKept.exitNote || null) : null,
      arriving: String(arrivingPer[key] || '0'),
      moving: moving.toString(),
      redoing: key === 'BTC' ? '0' : String(redoingPer[key] || '0'),
      keptSafe: key === 'BTC' ? '0' : String(keptSafePer[key] || '0'),
      vesting: vest > 0n ? vestingFor(vestLots, key) : [],
      vestingAtoms: vest.toString(),
      total: total.toString(),
      frozen: key === 'BTC' ? '0' : String(frozenPer[key] || '0'),
      refStr: A.refValueStr(key, total, ref),
      refVal: (() => { const rv = A.refValue(key, total, ref); return rv ? rv.v : null; })(),
      verified: A.assetVerified(key), registered: A.assetRegistered(key), domain: A.assetDomain(key),
      restricted: key.startsWith('oamp:'),
      legend: key.startsWith('oamp:') ? openamp.composeLegend(key.slice(5)) : null,
      feePriced: (() => { try { return key !== 'BTC' && !key.startsWith('oamp:') && !!A.feeRateEntry(key); } catch { return false; } })(),
    });
  };

  // Dual-chain + equal standing: BTC (parent chain) always shows, even at 0;
  // every other asset only when its total is non-zero; nothing is pinned or
  // privileged beyond that. Headline = portfolio total in the reference currency.
  push('BTC', bal.btc, true);
  // A board the leaf wallet just made spent these coins, and its leaf counts as arriving already:
  // until this reading of the chain shows them spent, they come off the chain's part.
  for (const h of Object.keys(bal.seq)) push(h, await leaves.onchainLess(h, bal.seq[h], engine.seqTxHeld), false);
  // LN-only balances: an asset can live ENTIRELY in Lightning channels (bought
  // on the LNDEX, zero on-chain trace) — it must show like any other holding.
  for (const k of Object.keys(lnSum.perKind)) {
    if (k === 'BTC' || (k in bal.seq)) continue;
    // alwaysShow: a live channel whose balance sits under the channel reserve
    // reads spendable 0, and hiding the row made real, settled funds invisible.
    push(k, 0n, true);
  }
  // An asset held only as leaves still has its row; so does the Sequence token when all
  // of it is staked.
  for (const k of Object.keys(leafPer)) {
    if (k in bal.seq || k in lnSum.perKind) continue;
    push(k, 0n, false);
  }
  if (policy && stakedAtoms > 0n && !(policy in bal.seq) && !(policy in lnSum.perKind) && !(policy in leafPer)) push(policy, 0n, false);
  // And an asset held only as what vests later.
  for (const k of vestingAssets(vestLots)) {
    if (k in bal.seq || k in lnSum.perKind || k in leafPer || (k === policy && stakedAtoms > 0n)) continue;
    push(k, 0n, false);
  }
  for (const [id, atoms] of Object.entries(openamp.balancesMap())) push('oamp:' + id, atoms, false);
  rows.sort((a, b) => (a.key === 'BTC' ? -1 : b.key === 'BTC' ? 1 : (b.refVal || 0) - (a.refVal || 0)));

  let totalRef = 0, anyPriced = false;
  for (const r of rows) if (r.refVal != null) { totalRef += r.refVal; anyPriced = true; }

  if (!(await lnWalletOpen()) || await walletTagNow() !== lnTag) throw new Error('the wallet changed');
  checkWallet(generation);
  const snapshot = {
    rows,
    mode: walletMode,
    generation,
    tag: await walletTagNow(),
    hidden: await hiddenAssets().catch(() => []),
    ref, refOptions: A.refOptions(),
    totalRefStr: anyPriced ? A.fmtRef(totalRef, ref) : null,
    pricesStale: A.pricesStale(),
    scanned: bal.scanned,
    lnDeployed: lnSum.deployed,
    heldSeq,
    lnCapable: ln.capableKinds(heldSeq),
    registryAssets: A.registryAssets(),
    oampAid: openamp.aid() || null,
    oampAssets: Object.values(openamp.assets()).map((a) => ({ id: a.id, ticker: a.ticker, name: a.name, precision: a.precision, enforcement: a.enforcement })),
    pendingMove: await ln.pendingMove(),
    policyHex: engine.getPolicyHex(),
    explorerTx: EXPLORER_TX, explorerT4Tx: EXPLORER_T4_TX,
  };
  checkWallet(generation);
  return snapshot;
}

// ---- send routing (popup review flow) ----
async function prepareSend({ rows, feeAsset, feeRate }) {
  await engine.ensureOpen();
  if (!rows || !rows.length) throw new Error('add a recipient');
  const kinds = new Set(rows.map((r) => (r.asset === 'BTC' ? 'btc' : r.asset.startsWith('oamp:') ? 'oamp' : 'seq')));
  if (kinds.size > 1) throw new Error('BTC, Sequentia, and restricted-asset sends cannot be mixed in one transaction');
  const kind = [...kinds][0];
  if (kind === 'btc') {
    if (rows.length !== 1) throw new Error('one recipient per Bitcoin transaction');
    const r = await dm.duringPayment(() => engine.prepareBtcSend(rows[0].addr, rows[0].amtS, feeRate));
    return { ...r, kind: 'btc' };
  }
  if (kind === 'oamp') {
    if (rows.length !== 1) throw new Error('one recipient per restricted-asset transfer');
    const row = rows[0];
    const meta = A.assetMeta(row.asset);
    const atoms = parseAtoms(row.amtS, meta.precision);
    const r = await openamp.prepareTransfer(row.asset.slice(5), row.addr.trim(), atoms.toString());
    return { ...r, kind: 'oamp' };
  }
  const r = await engine.prepareSeqSend(rows, feeAsset, feeRate);
  return { ...r, kind: 'seq' };
}

async function confirmSend({ id, kind }) {
  if (kind === 'oamp') return await openamp.completeTransfer(id);
  const r = kind === 'btc' ? await dm.duringPayment(() => engine.confirmSend(id)) : await engine.confirmSend(id);
  dm.noteOwnPayment(r.chain);
  return r;
}

// ---- the UI method table ----
const uiMethods = {
  'state': async () => ({
    hasVault: await vaultExists(),
    unlocked: !!(await sessionMnemonic()),
    network: 'sequentia-testnet',
    pendingApproval: router.anyPendingApproval(),
  }),
  'generateMnemonic': async () => ({ mnemonic: await engine.randomMnemonic(12) }),
  'create': async ({ mnemonic, password }) => {
    await engine.validateMnemonic(mnemonic);
    await vaultCreate(mnemonic, password);
    // Another wallet, made: nothing of the one before is followed from here on (a create refused
    // above leaves the open wallet as it was, its trades followed).
    bgTrades.stop('wallet');
    openamp.resetOpenamp();
    await openamp.clearTransferHistory().catch(() => {});
    lnCache.invalidate();
    staking.dropAllReviews();
    await leaves.stop();
    await dm.stopArk();
    engine.closeWallet();
    openamp.resetOpenamp();
    await engine.openFromPhrase(mnemonic);
    const newTag = await walletTagNow().catch(() => null);
    await lnCache.wipe(lnIo.del, newTag).catch(() => {});
    await dm.forgetWallet(newTag).catch(() => {});
    await afterUnlock();
    return { ok: true };
  },
  'unlock': async ({ password }) => {
    const phrase = await vaultUnlock(password);
    await engine.openFromPhrase(phrase);
    await afterUnlock();
    return { ok: true };
  },
  'lock': async () => { await doLock(); return { ok: true }; },
  'revealMnemonic': async ({ password }) => ({ mnemonic: await vaultUnlock(password) }),
  'sync': async () => { await engine.ensureOpen(); await engine.sync(); await openamp.refreshBalances().catch(() => {}); dm.boardBtcSoon().catch(() => {}); return { ok: true }; },
  'overview': async (p) => overview(p || {}),
  'receive': async ({ confidential, fresh }) => {
    await engine.ensureOpen();
    const a = fresh ? engine.newAddress(!!confidential) : engine.currentAddress(!!confidential);
    return { ...a, qr: engine.qrFor(a.address) };
  },
  'oampReceive': async ({ assetId }) => {
    const address = await openamp.depositAddress(assetId);
    return { aid: openamp.aid(), address, qr: address ? engine.qrFor(address) : null, aidQr: engine.qrFor(openamp.aid()) };
  },
  // --- staking pools -------------------------------------------------------
  // Delegation: lend the weight this wallet's staking key already carries,
  // move it, take it back. Running a pool means being online with the signing
  // key on the machine producing blocks, so it is not offered from a browser
  // popup.
  'stakingOverview': async () => {
    if (!(await engine.ensureOpen())) throw new Error(staking.WALLET_LOCKED_READ);
    if (!staking.supported()) return { supported: false };
    // The board is advisory. Leaving must work whether or not it answers, so a
    // board failure is reported rather than allowed to fail the whole call.
    let board = null, boardError = null;
    try { board = await staking.fetchPools(); }
    catch (e) { boardError = String((e && e.message) ?? e); }
    // This worker's first read of today's network fees: no step is planned before it.
    await staking.freshRates();
    // Where the wallet stands with pools, read from the chain and the mempool now (never
    // remembered): in a pool, leaving, a step waiting, none, or could not read. `notices`
    // are said once by the popup that receives them.
    const signer = engine.getSigner();
    if (!signer) throw new Error(staking.WALLET_LOCKED_READ);
    const stakerKey = signer.stakerPublicKey();
    const st = await staking.stakingStateNow(board, { notices: true });
    const delegation = st.state === 'in-pool' || st.state === 'leaving' ? st.record : null;
    const kept = st.state === 'unknown' && engine.getSigner()?.stakerPublicKey() === stakerKey
      ? await staking.keptReadingNow() : null;
    return {
      supported: true,
      board,
      boardError,
      staking: st,
      // While it cannot be read, the last reading the balance keeps (ten minutes at most), and when.
      kept,
      delegation,
      warnings: staking.warnings(delegation, board),
      stakerKey,
      rates: staking.ratesState(),
    };
  },
  // --- staking rewards, and converting them --------------------------------
  // A staker is paid the fees of the blocks it earns from, in whichever assets
  // the payers chose. The two decisions that must not differ between wallets --
  // which coins are rewards, and which of them to sell -- are SWK's, reached
  // through the kit's wasm; everything here is this wallet's own rails.
  'rewardsOverview': async () => {
    await engine.ensureOpen();
    const ctx = rewardConvertContext();
    let report = null, error = null;
    try { report = await rewards.runAutoConvert(ctx, { dryRun: true }); }
    catch (e) { error = String((e && e.message) ?? e); }
    let totals = [];
    try {
      totals = rewards.totalsOf(ctx.engine.attributeStakingRewards(
        JSON.stringify(ctx.walletTxs()), JSON.stringify(ctx.stakingKeys()),
        Number(ctx.tipHeight() || 0), Number(sequentiaCoinbaseMaturity()))).map((t) => ({
          asset: t.asset, mature: t.mature.toString(), immature: t.immature.toString(),
          outputs: t.outputs, sources: t.sources,
        }));
    } catch (e) { if (!error) error = String((e && e.message) ?? e); }
    return {
      settings: await rewards.rewardSettings(),
      totals,
      considered: (report ? report.considered : []).map((r) => ({
        ...r,
        ticker: (A.assetMeta(r.batch.asset) || {}).ticker || r.batch.asset.slice(0, 8),
      })),
      recent: (await rewards.conversions()).filter((c) => c.state === 'done').slice(0, 5),
      error,
    };
  },
  'rewardsSetConvert': async (patch) => {
    const next = await rewards.setRewardSettings(patch || {});
    // Act on it now rather than at the next alarm: a staker who just switched
    // it on should not have to wonder whether anything is happening.
    if (next.enabled) runRewardPass().catch(() => {});
    return next;
  },

  // The stakes of this wallet's key, under either lock, and the two steps that end
  // one: each reviewed in the popup before the kit builds and signs it.
  'stakes': async () => {
    if (!(await engine.ensureOpen())) throw new Error(staking.WALLET_LOCKED_READ);
    // Whether this session has read today's fees: until it has, no step of a stake is offered.
    await staking.freshRates();
    return { ...(await staking.listStakes()), rates: staking.ratesState() };
  },
  'stakeUnbondReview': async ({ txid }) => { await engine.ensureOpen(); return await staking.prepareUnbond(txid); },
  'stakeClaimReview': async ({ txid }) => { await engine.ensureOpen(); return await staking.prepareClaim(txid); },
  'stakeStepConfirm': async ({ id, shown, remember }) => {
    if (!(await engine.ensureOpen())) throw new Error(staking.WALLET_LOCKED);
    const r = await staking.confirmStakeStep(id, shown, remember || null);
    engine.syncFresh().catch(() => {});
    return r;
  },
  'stakeStepDrop': async ({ id }) => { staking.dropStakeReview(id); return { ok: true }; },
  // Joining, moving and leaving a pool: each built here as a review, shown in the
  // popup, and sent only once it is confirmed there.
  'stakeJoinReview': async ({ signer }) => {
    await engine.ensureOpen();
    // Default mode: tSEQ that vests later cannot pay what a join takes; said with its date.
    if ((await leaves.mode()) === 'user') await dm.refuseIfVesting(engine.getPolicyHex(), await staking.joinCostAtoms());
    // Two transactions: the wallet pays its staking key, then the record is
    // created from that coin (or from a coin an earlier join of this wallet left there).
    return await staking.prepareJoinReview(signer);
  },
  // `rotateTo` null: leave.
  'stakeSpendReview': async ({ rotateTo }) => { await engine.ensureOpen(); return await staking.prepareSpendReview(rotateTo || null); },
  'stakeRecordConfirm': async ({ id, shown }) => {
    if (!(await engine.ensureOpen())) throw new Error(staking.WALLET_LOCKED);
    const r = await staking.confirmRecordReview(id, shown);
    engine.syncFresh().catch(() => {});
    return r;
  },
  'stakeRecordDrop': async ({ id }) => { staking.dropRecordReview(id); return { ok: true }; },
  // An idle stake: the question to ask now (null: none), whether a delegation is
  // live now (the question's Join reads it again), and the owner's answer.
  'stakeIdleQuestion': async () => {
    if (!(await engine.ensureOpen())) return null;
    return await staking.idleQuestion();
  },
  'stakeDelegationNow': async () => { await engine.ensureOpen(); return await staking.delegationNow(); },
  'stakeIdleAnswer': async (a) => { await engine.ensureOpen(); return staking.answerIdle(a || {}); },
  // A stake set to be taken back: Keep staked clears it.
  'stakeSetFlag': async ({ txids, withdraw }) => { await engine.ensureOpen(); return staking.setStakeFlag(txids || [], !!withdraw); },
  // The steps due for stakes set to be taken back, each for the popup to show as its review.
  'stakeWithdrawDue': async () => {
    if (!(await engine.ensureOpen())) return [];
    try { return await staking.withdrawDue(); } catch { return []; }
  },
  'prepareSend': prepareSend,
  'sendMax': async (p) => { await engine.ensureOpen(); return await engine.seqSendMax(p || {}); },
  'sendFigures': async (p) => { await engine.ensureOpen(); return engine.sendFigures(String((p && p.asset) || '')); },
  'confirmSend': confirmSend,
  'dropSend': async ({ id, kind }) => { kind === 'oamp' ? openamp.dropTransfer(id) : engine.dropPrepared(id); return { ok: true }; },
  'history': async () => {
    await engine.ensureOpen();
    const [seq, btc, oamp] = await Promise.all([
      Promise.resolve(engine.seqHistory()),
      engine.btcHistory().catch(() => []),
      openamp.transferHistory(),
    ]);
    // Attach display meta so the popup needs no asset table of its own.
    const withMeta = (list) => list.map((t) => ({
      ...t,
      display: Object.entries(t.deltas).map(([h, v]) => ({ ticker: A.assetMeta(h).ticker, precision: A.assetMeta(h).precision || (h === 'BTC' ? 8 : 0), atoms: v })),
    }));
    // What the wallet sped up (child pays for parent): each child, and the transaction it sped up.
    const children = await engine.spedChildren().catch(() => ({}));
    return { seq: await dm.withInstantRows(withMeta(seq)), btc: withMeta(btc), oamp, children };
  },
  // Developer mode: speed up one waiting transaction (`chain` seq | btc; `rate` optional:
  // reference atoms a kvB for Sequentia, sat/vB for Bitcoin).
  'speedUp': async ({ chain, txid, rate }) => { await engine.ensureOpen(); return await engine.speedUp({ chain, txid, rate }); },
  'feeAssets': async () => {
    await engine.ensureOpen();
    const bal = await engine.balances();
    const held = Object.keys(bal.seq).filter((h) => BigInt(bal.seq[h] || 0) > 0n);
    const priced = A.feePricedAssets(held);
    const policy = engine.getPolicyHex();
    if (!priced.includes(policy) && (() => { try { A.feeRateFor(policy); return true; } catch { return false; } })()) priced.unshift(policy);
    return { assets: priced.map((h) => ({ hex: h, ticker: A.assetMeta(h).ticker })) };
  },
  'lnBuyRoom': async (p) => { await engine.ensureOpen(); return ln.buyInboundRoom(p); },
  'lnInvoice': async ({ kind, amount, memo }) => await ln.createInvoice({ kind, atoms: amount, memo }),
  'lnPay': async ({ kind, bolt11 }) => (kind === 'BTC' ? await dm.duringPayment(() => ln.payInvoice({ kind, bolt11 })) : await ln.payInvoice({ kind, bolt11 })),
  'lnMove': async ({ kind, amount }) => await ln.moveToLightning({ kind, atoms: amount }),
  'lnClose': async ({ kind }) => await ln.closeToChain({ kind }),
  // --- the wallet's mode, and leaves (developer mode) ---
  'getMode': async () => ({ mode: await leaves.mode(), words: MODE_WORDS }),
  // Report a problem: what the popup adds to a report, and the phrase check, made here
  // because only the unlocked worker holds the phrase. Neither answer carries it.
  'reportContext': async () => {
    let address = '';
    try { await engine.ensureOpen(); address = engine.currentAddress(false).address; } catch {}
    return { errors: workerErrors.list(), mode: await leaves.mode(), address };
  },
  'reportCheck': async ({ report }) => ({ refusal: reportRefusal(report || {}, await sessionMnemonic()) }),
  // --- default mode (src/default-mode.js) ---
  'default.receiveCode': async ({ sats, asset, amount, fresh, confidential, full }) => await dm.receiveCode({ sats, asset, amount, fresh, confidential, full }),
  'default.receiveChoices': async () => await dm.receiveChoices(),
  'default.assetInvoiceState': async ({ hash }) => await dm.assetInvoiceState(String(hash)),
  // The payment name (vendor/lnaddr.js), whose link the offscreen document keeps.
  'default.name': async () => await dm.nameState(),
  'default.nameEnsure': async () => await dm.nameEnsure(),
  'default.nameRegister': async ({ name }) => await dm.nameRegister(String(name || '')),
  'default.nameRelease': async () => await dm.nameRelease(),
  'default.nameWords': async () => await dm.nameWords(),
  // Asked by that link for the stock it leaves with the name service (vendor/name-stock.js): a new
  // receive code at the address `index`, and the indices the stock picks from.
  'default.nameCode': async ({ index }) => await dm.nameCode({ index: Number(index) }),
  'default.nameIndices': async () => await dm.nameIndices(),
  'default.holdReads': async ({ ms }) => { await leaves.holdReads(ms); return { ok: true }; },
  'default.holdUpkeep': async ({ ms }) => { await leaves.holdUpkeep(ms); return { ok: true }; },
  'default.invoiceReceived': async ({ hash }) => await dm.invoiceReceived(hash),
  'default.faucet': async ({ asset }) => await dm.faucet(asset || ''),
  'default.faucetReceived': async () => ({ claimed: await dm.faucetReceived() }),
  'default.prepareSend': async (p) => await dm.prepareSend(p || {}),
  'default.sendMax': async (p) => await dm.sendMax(p || {}),
  // All of the wallet's tSEQ to its own address in the clear, through the mode's own Send review
  // (default mode's plan, or developer mode's prepared send): what ends a join's wait on its coin.
  'sendAllHome': async () => {
    await engine.ensureOpen();
    // Its fee is paid in tSEQ: without tSEQ's rate this session, it says so and sends nothing.
    try { A.policyFeeRate(); } catch { throw new Error(STAKE_WORDS.sendAllNoFee); }
    if ((await leaves.mode()) === 'user') return { mode: 'user', plan: await dm.sendAllHome() };
    const policy = engine.getPolicyHex();
    const prep = await engine.prepareSeqSend([{ addr: engine.currentAddress(false).address, amtS: '0', asset: policy, drain: true }], policy);
    return { mode: 'developer', prep: { ...prep, kind: 'seq' } };
  },
  'default.confirmSend': async (p) => { const r = await dm.confirmSend(p || {}); engine.sync().catch(() => {}); return r; },
  'default.cancelSend': async (p) => dm.cancelSend(p || {}),
  'default.addressPayment': async (p) => await dm.addressPayment(p || {}),
  'default.addressNews': async () => ({ news: await dm.addressNews() }),
  'default.addressPaymentTold': async (p) => await dm.addressPaymentTold(p || {}),
  'default.joined': async () => ({ joined: !!(await leaves.config()), open: !!((await leaves.status().catch(() => ({}))).open), ark: await dm.arkIsOpen(),
    boardConfirmations: Number(((await dm.arkInfo()) || {}).required_board_confirmations) || null }),
  // The trade composer (popup) asks the leaf library and the ark through these.
  // `person`: the popup's composer asks while a person waits on a quote or a confirmation.
  // `tag`: the wallet the composer was opened for: a command for another wallet than the one open is
  // refused, unsent (src/leaves.js runUser).
  'default.leaf': async ({ command, args, person, tag, generation }) => {
    try { return await leaves.runUser(String(command), args || {}, { person: !!person, tag: tag || undefined, guard: generation ? walletGuard(generation) : null }); }
    catch (e) { throw ((await leaves.mode()) === 'developer' ? e : dm.userRefusal(e)); }
  },
  // The composer's chain money (src/composer-hooks.js), for the wallet it was opened for only: what
  // the chain holds of each asset (`onchain`, and `less` what a board just took), the fee margin of
  // a move in, and the leaf wallet's balance and state.
  'default.chainFacts': async ({ assets, tag, generation }) => {
    // The wallet asked for, checked after every wait, and handed to what reads or writes.
    const guard = walletGuard(generation);
    const check = () => checkWallet(generation);
    check();
    const leaf = await leaves.chainFacts({ tag, generation });
    check();
    await engine.ensureOpen(guard);
    check();
    const bal = await engine.balances(guard);
    check();
    const out = { ...leaf, restoring: !!leaf.restoring || (!!leaf.open && !bal.scanned), onchain: {}, less: {}, margin: {} };
    for (const h of (Array.isArray(assets) ? assets : []).filter((a) => /^[0-9a-f]{64}$/.test(a))) {
      const raw = engine.availableFor(h);
      out.onchain[h] = String(raw);
      out.less[h] = String(await leaves.onchainLess(h, raw, engine.seqTxHeld, { tag, guard }));
      check();
      try { out.margin[h] = String(feeMarginAtoms(A.feeRateFor(h), { vbytes: 4000 })); } catch { out.margin[h] = '0'; }
    }
    return out;
  },
  // A move in for a waiting trade, and the release of planned coins it needs: default mode only,
  // refused as default mode says it.
  'default.bringIn': async ({ id, asset, want, until, since, tag, generation }) => {
    if (!(await dm.isDefault())) return { done: true, value: null };
    try { return await leaves.composerOp('bringIn', { id: String(id), asset: String(asset), want: String(want || 0), until: Number(until), since: Number(since) }, { tag, generation }); }
    catch (e) { throw isWalletStopped(e) ? e : dm.userRefusal(e); }
  },
  'default.bringStop': async ({ id, tag, generation }) => await leaves.composerOp('bringStop', { id: String(id) }, { tag, generation }),
  'default.leafRelease': async ({ asset, leaves: ids, tag, generation }) => {
    if (!(await dm.isDefault())) return null;
    try { return await leaves.composerOp('release', { asset: String(asset), leaves: Array.isArray(ids) ? ids.map(String) : [] }, { tag, generation }); }
    catch (e) { throw isWalletStopped(e) ? e : dm.userRefusal(e); }
  },
  // A restricted asset's trade (src/restricted-hook.js), for the wallet the composer was opened
  // for only. The keys, the checks and the signatures stay here.
  'default.restricted': async ({ method, params, tag, generation }) => {
    const guard = walletGuard(generation);
    checkWallet(generation);
    if (tag !== await walletTagNow()) throw walletStopped();
    return await restrictedFor(method, params || {}, guard);
  },
  // An on-chain covenant fill (src/onchain-hook.js), for the wallet the composer was opened
  // for only. The keys, coin selection, verification, and signing stay here.
  'default.onchain': async ({ method, params, tag, generation }) => {
    const guard = walletGuard(generation);
    checkWallet(generation);
    if (tag !== await walletTagNow()) throw walletStopped();
    return await onchainFor(method, params || {}, guard);
  },
  // The popup confirmed a trade: followed from here whenever the popup is closed.
  'wallet.check': async ({ generation, tag }) => { checkWallet(generation); if (!(await sessionMnemonic()) || tag !== await walletTagNow()) throw walletStopped(); checkWallet(generation); return true; },
  'trades.started': async () => { bgTrades.kick('trade-start'); return { ok: true }; },
  // The Trade tab's reads of the operator's `info` (its anchor depth, the assets it supervises): a
  // person opened the tab.
  'default.leafInfo': async () => await leaves.ask('info'),
  // The composer asks for this when an asset is held but not payable yet: the leaf host syncs,
  // which boards what is on the chain.
  'default.prepare': async ({ generation } = {}) => { await leaves.hostOp('syncSoon', {}, generation ? walletGuard(generation) : () => true); return { ok: true }; },
  // Hide an asset from the balance list and the pickers' first rows, or show it again.
  'setHidden': async ({ hex, on }) => ({ hidden: await setHidden(String(hex || ''), !!on) }),
  'default.assetMeta': async ({ hexes }) => {
    const out = {};
    // `price`: one whole unit's price on the feed, in USD, or null (the trade engine's fairRate).
    for (const h of hexes || []) if (/^[0-9a-f]{64}$/.test(h)) { const m = A.assetMeta(h); out[h] = { ticker: m.ticker, precision: m.precision, price: A.unitPrice(h) }; }
    if ((hexes || []).includes('BTC')) out.BTC = { ticker: 'BTC', precision: 8, price: A.unitPrice('BTC') };
    return out;
  },
  // `tag`: the wallet the popup's composer was opened for; refused while another is open.
  'default.ark': async ({ method, args, tag, generation }) => await dm.arkLightning(String(method), args, { tag: tag || undefined, generation, guard: generation ? walletGuard(generation) : null }),
  'default.boardBtcFor': async ({ sats, tag, generation }) => await dm.boardBtcFor(sats, { tag, guard: generation ? walletGuard(generation) : null }),
  'default.btcAtAddress': async () => ({ sats: await dm.btcAtAddress() }),
  'default.exitEstimate': async () => await dm.exitEstimate(),
  'default.exitStart': async ({ vtxos }) => await dm.exitStart(vtxos),
  // Removes the wallet from this browser: its leaf and ark wallets are closed first, so a
  // wallet made next shows none of their coins. The phrase is the way back.
  'removeWallet': async ({ password }) => {
    await vaultUnlock(password);
    bgTrades.stop('remove');
    openamp.resetOpenamp();
    const tag = tagOf(engine.getWollet() ? engine.getWollet().descriptor().toString() : '');
    const arkTag = tag || await walletTagNow().catch(() => null);
    // What the staking steps noted for this wallet's staking key goes with it.
    try { await engine.ensureOpen(); stakeRecordsLib.forgetStakeNotes(globalThis.localStorage, engine.getSigner().stakerPublicKey()); } catch {}
    await dm.closeWallets();
    engine.closeWallet();
    openamp.resetOpenamp();
    await vaultDestroy(password);
    await lnCache.wipe(lnIo.del, arkTag);
    await clearPaidRoomReceipts(chrome.storage.local);
    await openamp.clearTransferHistory().catch(() => {});
    await dm.forgetWallet(arkTag).catch(() => {});
    emitToAll('accountsChanged', { accounts: [] });
    return { ok: true };
  },
  // The leaf wallet keeps running in user mode (its coins have dates to keep); only
  // what is shown and what a site may reach follows the mode.
  'setMode': async ({ mode }) => {
    const m = await leaves.setMode(mode);
    emitToTabs('modeChanged', { mode: m }, null).catch(() => {});
    // Told to the leaf host at once, open or still starting: a join under way read the mode
    // before this change and must not board coins after it.
    if (m === 'developer') { const st = await leaves.modeStamp(); leaves.tellDefaults(false, st.at).catch(() => {}); }
    dm.autoJoin().then(() => leaves.ensureRunning()).then(() => dm.syncDefaults()).catch(() => {});
    return { mode: m };
  },
  'default.reviewBusy': async () => {
    const s = await leaves.status();
    return !!(s.diag?.running && s.diag?.queue?.waiting);
  },
  'leaves.state': async () => {
    const cfg = await leaves.config();
    const out = { mode: await leaves.mode(), joined: !!cfg, status: null, balance: null, schedule: null, error: null };
    if (cfg) {
      out.server = cfg.server; out.nodeUrl = cfg.node_url; out.operator = cfg.operator || null;
      out.hasNodePassword = !!(await leaves.hasNodePassword());
    }
    if (out.mode !== 'developer' || !cfg || !(await sessionMnemonic())) return out;
    try {
      await leaves.ensureRunning();
      out.status = await leaves.status();
      out.balance = await leaves.run('balance');
      out.schedule = await leaves.run('schedule');
      out.plans = ((await leaves.run('plans')) || {}).plans || [];
      out.coins = (await leaves.run('coins')) || [];
      // The assets the operator serves issuer-operated, each with its Supply in developer mode.
      out.issuerAssets = issuerAssets(await leaves.run('info'));
    } catch (e) { out.error = String((e && e.message) ?? e); }
    return out;
  },
  // Developer-only channel actions and routed payments require an unlocked wallet.
  'leaves.channel': async ({ command, args = {} }) => {
    if (!(await sessionMnemonic())) throw new Error('Unlock your wallet first.');
    if ((await leaves.mode()) !== 'developer') throw new Error('Channel controls require developer mode.');
    if (!['channel_sync', 'channel_fold', 'channel_exit', 'channel_code', 'channel_open', 'quote', 'participate', 'send'].includes(command))
      throw new Error('Unknown channel action.');
    try { return await leaves.runUser(command, args, { person: true }); }
    catch (e) { throw Object.assign(new Error(e?.message || 'The channel action could not be completed. Please try again.'), { kind: e?.kind, code: e?.code }); }
  },
  // The cached channel leaves and those a payer can pay, in either mode.
  'leaves.channels': async () => {
    const st = await leaves.status().catch(() => null);
    return { channels: (st && st.channels) || [], payable: (st && st.payable) || {} };
  },
  // Every coin home while the operator does not answer, in either mode (the web wallet's "Take my
  // coins home"): what the host says of it, each coin's way home quoted by the library, and those
  // quotes sent home on the fees shown. The host carries every step.
  'leaves.home': async () => {
    if (!(await leaves.config()) || !(await sessionMnemonic())) return { home: null };
    const st = await leaves.hostOp('status');
    return { home: (st && st.home) || null };
  },
  'leaves.homeQuote': async () => ({ quote: await leaves.hostOp('homeQuote') }),
  // Developer mode's exit drill, one leaf at a time: what its run broadcasts, quoted, then the run
  // on the fees shown (the library refuses any other).
  'leaves.exitQuote': async ({ leaf }) => ({ quote: await leaves.run('exit_quote', { leaf_id: String(leaf) }) }),
  'leaves.exit': async ({ leaf, shown, feeAsset }) => ({ result: await leaves.run('exit', { leaf_id: String(leaf), shown: shown || {}, ...(feeAsset ? { fee_asset: String(feeAsset) } : {}) }) }),
  'leaves.takeHome': async ({ quote }) => ({ result: await leaves.hostOp('takeHome', { quote: quote || {} }) }),
  // Another operator: the trades followed for the one before are not followed through this one.
  'leaves.join': async (cfg) => { bgTrades.stop('operator'); try { return { info: await leaves.join(cfg || {}) }; } finally { bgTrades.kick('operator'); } },
  'leaves.setNodePassword': async ({ password } = {}) => {
    if ((await leaves.mode()) !== 'developer') throw new Error(leaves.NOT_DEVELOPER);
    bgTrades.stop('operator');
    try { return await leaves.setNodePassword(password ?? ''); }
    finally { bgTrades.kick('operator'); }
  },
  'leaves.sync': async () => ({ result: await leaves.syncNow() }),
  // What the wallet does by itself, shown and steered in developer mode: `care` now, a
  // plan cancelled, and Release: the plan's current coin given up in the next round for a
  // leaf of the wallet's own that no plan names (`plan_release`), which ends the plan once
  // that round is final.
  'leaves.care': async () => ({ care: await leaves.careNow() }),
  'leaves.planCancel': async ({ plan }) => ({ result: await leaves.run('plan_cancel', { plan }) }),
  // The operator's report of an issuer-operated asset's supply, each mint and burn it
  // lists read again on the wallet's own node (the library's `supply`).
  'leaves.supply': async ({ asset }) => ({ supply: await leaves.run('supply', { asset: String(asset) }) }),
  // The operator's bond, read and watched now (the host does both at care's pace).
  'leaves.watchBond': async () => await leaves.watchBondNow(),
  'leaves.release': async ({ leaf }) => ({ result: await leaves.run('plan_release', { leaves: [String(leaf)] }) }),
  'getSettings': async () => ((await stGet('local', 'ext.settings')) || {}),
  'setSettings': async (p) => {
    const s = (await stGet('local', 'ext.settings')) || {};
    Object.assign(s, p || {});
    await stSet('local', 'ext.settings', s);
    return s;
  },
  'sites': async () => ({ sites: await perms.sites() }),
  'revokeSite': async ({ origin }) => {
    await perms.revoke(origin);
    router.cancelSitePrepareCoins(origin);
    emitToOrigin(origin, 'disconnect', {});
    return { ok: true };
  },
  'approval.get': async ({ id }) => {
    const p = id ? router.pendingApproval(id) : router.anyPendingApproval();
    return { approval: p, unlocked: !!(await sessionMnemonic()) };
  },
  'approval.unlock': async ({ password }) => {
    const phrase = await vaultUnlock(password);
    await engine.openFromPhrase(phrase);
    await afterUnlock();
    return { ok: true };
  },
  'approval.decide': async ({ id, approve, shown }) => await router.decideApproval(id, !!approve, shown ?? null),
  // The scripts a close of this wallet's own channel may pay, for the offscreen document's signers.
  'ownCloseScripts': async () => ((await engine.ensureOpen()) ? engine.ownCloseScripts() : []),
  // The rates the offscreen document's signers hold the daily Lightning limit at.
  'lnPaymentRates': async () => { ln.pushPaymentRates(); return ln.paymentRatesNow(); },
};

// ---- message dispatch ----
// The popup's reads, which a person opening it does not count as asking for anything.
const PASSIVE_UI = new Set(['default.nameCode', 'default.nameIndices', 'default.name', 'default.nameEnsure', 'default.receiveChoices', 'default.assetInvoiceState', 'state', 'overview', 'stakingOverview', 'rewardsOverview', 'stakes', 'history', 'feeAssets', 'getMode',
  'default.joined', 'default.leafInfo', 'default.assetMeta', 'default.btcAtAddress', 'leaves.state', 'leaves.channels', 'leaves.home', 'getSettings', 'sites', 'sync',
  'ownCloseScripts', 'lnPaymentRates', 'default.reviewBusy', 'default.chainFacts']);
// Read by itself on a timer while a tab is merely open: it never puts off the auto-lock.
const UNTOUCHING_UI = new Set(['default.chainFacts']);
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // The leaf wallet's events, from its host in the offscreen document: relayed to
  // connected sites (an open wallet page hears the same message itself).
  // Leaf events reach sites only in developer mode; the balance is kept for the popup in
  // either mode.
  // The Bitcoin ark wallet's balance, from its host: kept for the popup's BTC figure.
  if (msg && msg.scope === 'ark-event' && sender.id === chrome.runtime.id) {
    if (msg.event === 'arkBalance') {
      dm.rememberArkSum(msg.data)
        .then(() => chrome.runtime.sendMessage({ scope: 'ui-event', event: 'leaves-changed' }).catch(() => {}))
        .catch(() => {});
    }
    return false;
  }
  if (msg && msg.scope === 'leaf-event' && sender.id === chrome.runtime.id) {
    if (msg.event === 'leafBalance') {
      leaves.rememberLeafSum(msg.data && msg.data.balance, msg.data && msg.data.frozen, msg.data && msg.data.redoing, msg.data && msg.data.boards, msg.data && msg.data.vesting)
        .then(() => chrome.runtime.sendMessage({ scope: 'ui-event', event: 'leaves-changed' }).catch(() => {}))
        .catch(() => {});
    } else if (msg.event === 'leafArrived' || msg.event === 'leafSyncDue') {
      // A payment into a channel was paid to the code shown: a new one is made, as after any
      // payment to it.
      if (msg.event === 'leafArrived' && msg.data && msg.data.kind === 'channel') dm.forgetCode().catch(() => {});
      if (msg.event === 'leafArrived') dm.noteInstantArrival(msg.data).catch(() => {});
      // The wallet tag is for the history only; sites are not told it.
      const { tag: _tag, ...pub } = msg.data || {};
      leaves.mode().then((m) => { if (m === 'developer') return emitToConnected(msg.event, msg.data ? pub : msg.data); }).catch(() => {});
    } else if (msg.event === 'channelsChanged') {
      // The channels a payer can pay changed: the receive code is made again, to name them.
      dm.forgetCode().catch(() => {});
    } else if (msg.event === 'leafTake') {
      // A take changed: told to the site that made it, in developer mode; a take done
      // is marked so, and the host stops syncing for it.
      (async () => {
        const c = await leafTrade.takeChanged(msg.data || {});
        if (!c) return;
        if (['released', 'void'].includes(c.answer.stage)) {
          await updateTake(c.answer.take, { done: true });
          leafTrade.watchTakes().catch(() => {});
        }
        if ((await leaves.mode()) === 'developer') await emitToTabs('leafTake', c.answer, [c.origin]);
      })().catch(() => {});
    } else if (msg.event === 'leafSynced') {
      leafTrade.progressOrders().catch(() => {});
      leafResting.progressResting().catch(() => {});
      siteTrade.follow().catch(() => {});
    }
    return false;
  }
  // A background pass's command, from the offscreen document (offscreen-trades.js): answered only for
  // the wallet it was started for, while that wallet is open and unlocked (src/bg-trades.js).
  if (msg && msg.scope === 'utrade-ask') {
    if (sender.id !== chrome.runtime.id || !String(sender.url || '').startsWith(chrome.runtime.getURL('offscreen.html'))) {
      sendResponse({ ok: false, error: { message: 'forbidden' } });
      return false;
    }
    answerWire(bgTrades, msg).then(sendResponse);
    return true;
  }
  // Offscreen-document job telemetry: relay progress to the dapp pages.
  if (msg && (msg.scope === 'oln-progress' || msg.scope === 'oln-done' || msg.scope === 'oln-ping' || msg.scope === 'oln-store')) {
    if (msg.scope === 'oln-progress') emitToAll('dexProgress', { text: msg.text, job: msg.job });
    if (msg.scope === 'oln-done') { emitToAll('dexJobDone', { job: msg.job }); refreshLnAfterSwap(msg.job).catch(() => {}); }
    // oln-ping wakes/extends this worker (a live worker retains the offscreen
    // page); stamp its arrival so a post-mortem can see the page was alive.
    if (msg.scope === 'oln-ping') stSet('local', 'ext.olnping.' + msg.job, Date.now()).catch(() => {});
    // oln-store: the offscreen page's ONLY route to storage — offscreen
    // documents get no chrome API beyond runtime messaging, so job records
    // are written here on its behalf (and the message wakes this worker).
    if (msg.scope === 'oln-store' && sender.id === chrome.runtime.id && typeof msg.key === 'string' && msg.key.startsWith('ext.oln')) {
      stSet('local', msg.key, msg.val)
        .then(() => sendResponse && sendResponse({ ok: true }))
        .catch(() => sendResponse && sendResponse({ ok: false }));
      return true;
    }
    sendResponse && sendResponse({ ok: true });
    return false;
  }
  (async () => {
    try {
      await walletReady;
      if (msg && msg.scope === 'ui') {
        // Only extension pages may use the ui scope.
        if (sender.id !== chrome.runtime.id || (sender.url && !sender.url.startsWith('chrome-extension://'))) {
          throw new Error('forbidden');
        }
        const fn = uiMethods[msg.method];
        if (!fn) throw new Error('unknown ui method: ' + msg.method);
        // Something a person asked for: the wallet's own moves wait twenty seconds after it.
        if (!PASSIVE_UI.has(msg.method)) lnToArk.notePerson();
        if (!UNTOUCHING_UI.has(msg.method)) await touchAutoLock();
        const generation = msg.params?.generation;
        if (generation) checkWallet(generation);
        const result = await fn(msg.params || {});
        if (generation) checkWallet(generation);
        sendResponse({ ok: true, result });
        return;
      }
      if (msg && msg.scope === 'dapp') {
        const origin = dappOriginFromSender(sender);
        if (!origin) throw new Error('bad origin');
        const result = await router.handleDappRequest(origin, msg.method, msg.params || {});
        sendResponse({ ok: true, result });
        return;
      }
      sendResponse({ ok: false, error: 'unknown scope' });
    } catch (e) {
      const code = router.publicErrorCode && router.publicErrorCode(e);
      sendResponse({ ok: false, error: String((e && e.message) ?? e), ...(code ? { code } : {}) });
    }
  })();
  return true;   // async response
});


// --- reward auto-conversion ------------------------------------------------
// The facts SWK's attribution needs, and the rails this wallet sells on.
function rewardConvertContext() {
  const wollet = engine.getWollet();
  const signer = engine.getSigner();
  return {
    engine: { attributeStakingRewards, planRewardBatches, decideRewardConversion,
              sequentiaCoinbaseMaturity },
    walletTxs: () => {
      let txs = [];
      try { txs = wollet.transactions(); } catch { return []; }
      const out = [];
      for (const t of txs) {
        const outputs = [];
        try {
          for (const o of (t.outputs() || [])) {
            const w = o && o.get ? o.get() : null;
            if (!w) continue;
            let u; try { u = w.unblinded(); } catch { continue; }
            outputs.push({
              vout: Number(w.outpoint().vout()),
              scriptPubkey: w.scriptPubkey().toString(),
              asset: u.asset().toString(),
              value: Number(u.value()),
              spent: (typeof w.isSpent === 'function') ? !!w.isSpent() : false,
            });
          }
        } catch { continue; }
        if (!outputs.length) continue;
        let isCoinbase = false;
        try { isCoinbase = (typeof t.isCoinbase === 'function') ? !!t.isCoinbase() : false; } catch {}
        out.push({
          txid: t.txid().toString(),
          height: t.height() ?? null,
          isCoinbase,
          // A coinbase is never anyone's to send; off that path, "we sent it"
          // is what excludes our own withdrawal or re-pointing, which pay back
          // to the very staking key a pool payout would.
          fromMe: !isCoinbase && t.txType() === 'outgoing',
          ownedOutputs: outputs,
        });
      }
      return out;
    },
    stakingKeys: () => {
      let pub;
      try { pub = signer.stakerPublicKey(); } catch { return []; }
      if (!pub) return [];
      // A reward is only a reward if it lands on the P2WPKH the coinbase (or a
      // pot claim) actually pays -- so the script has to be the real one.
      let scriptHex;
      try {
        const bytes = Uint8Array.from((pub.match(/../g) || []).map((h) => parseInt(h, 16)));
        scriptHex = [...btcLib.p2wpkh(bytes).script].map((b) => b.toString(16).padStart(2, '0')).join('');
      } catch { scriptHex = null; }
      if (!scriptHex) return [];
      return [{ scriptPubkey: scriptHex, pubkey: pub, delegated: !!REWARD_DELEGATED }];
    },
    tipHeight: () => { try { return engine.getWollet().tip().height(); } catch { return 0; } },
    quoteFor: async ({ asset, atoms, target }) => {
      // Same-chain: what the covenant book pays. Cross-chain: what a maker
      // buying this asset for Bitcoin pays. Either way `null` means no market,
      // which is a WAIT and not an error.
      try {
        const quote = target === rewards.NATIVE_BTC ? 'BTC' : target;
        const mount = target === rewards.NATIVE_BTC ? 'pln' : 'chain';
        const o = await dex.fetchOffer(mount, asset, quote);
        if (!o) return null;
        // The rail rests WHOLE offers, so clamp to what staking paid rather
        // than taking the offer's size: selling more than was earned is the
        // one mistake this must not make.
        const offerAtoms = BigInt(o.want_amount ?? o.wantAmount ?? 0);
        const take = rewards.sliceForWholeHtlc(offerAtoms, BigInt(atoms));
        if (take <= 0n) return null;
        const q = dex.sameChainQuote(o, take);
        if (!q || !q.counterAtoms) return null;
        const whole = dex.sameChainQuote(o, BigInt(atoms));
        return {
          receives: Number(q.counterAtoms),
          reference: Number((whole && whole.counterAtoms) || q.counterAtoms),
        };
      } catch { return null; }
    },
    execute: async (plan) => {
      try {
        if (plan.target === rewards.NATIVE_BTC) {
          const job = await dex.prepareLnMarketOrder({
            base: plan.asset, quote: 'BTC', side: 'sell', baseAtoms: BigInt(plan.atoms),
          });
          return { ok: !!job, txid: job && (job.txid || job.jobId) };
        }
        const filled = await dex.prepareOnchainFill({
          mount: 'chain', base: plan.asset, quote: plan.target, takeBase: BigInt(plan.atoms),
        });
        return { ok: !!filled, txid: filled && filled.txid };
      } catch (e) {
        // Rethrow: the engine treats a throw as AMBIGUOUS and keeps the coins
        // claimed, which is the right answer when we cannot tell whether the
        // sale happened.
        throw e;
      }
    },
  };
}

let REWARD_DELEGATED = false;
let rewardPassBusy = false;

async function runRewardPass() {
  if (rewardPassBusy) return;
  rewardPassBusy = true;
  try {
    if (!(await rewards.rewardSettings()).enabled) return;
    await engine.ensureOpen();
    try {
      // Read completely; a read that does not answer keeps what was read before.
      const d = await staking.findDelegation(await staking.fetchPools().catch(() => null), { strict: true });
      REWARD_DELEGATED = !!(d && d.signer);
    } catch { /* could not read: never taken for "not in a pool" */ }
    await rewards.runAutoConvert(rewardConvertContext());
  } catch (e) {
    console.warn('[rewards] conversion pass failed:', (e && e.message) ?? e);
  } finally {
    rewardPassBusy = false;
  }
}

// Rewards arrive at block pace at best, and every pass reads the book, so
// looking more often would only cost requests. The alarm survives the service
// worker being unloaded, which a setInterval would not.
// At every start of the worker, what earlier versions kept to finish a join later is dropped, for
// every staking key this browser has held (the storage outlives a removed wallet): any coin such a
// join left at the staking address is in that wallet's balance, and its popup says so once.
hydrateShim().then(() => {
  const n = staking.dropLegacyJoins();
  if (n) console.log('[staking] dropped ' + n + ' join(s) an earlier version kept to finish later');
}).catch(() => {});

try {
  // Nothing about staking is done by itself: no pool step is kept to be sent later, and a stake's
  // steps are reviewed in the popup. The alarm earlier builds created to finish a join in flight
  // is cleared where it still exists.
  chrome.alarms.clear('stakeUpkeep').catch(() => {});
  chrome.alarms.create('rewardConvert', { periodInMinutes: 15 });
  chrome.alarms.onAlarm.addListener((a) => {
    if (a && a.name === 'rewardConvert') runRewardPass().catch(() => {});
  });
} catch { /* alarms unavailable in this context */ }
