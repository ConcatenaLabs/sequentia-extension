// A site's market and limit orders in user mode, settled the way the popup's Trade tab
// settles a trade: the web wallet's user composer engine (vendor/user-trade.js) behind its
// site adapter (vendor/site-orders.js), run here in the service worker. In user mode the
// wallet's coins are boarded into the operator's tree within a minute, so this is how a site
// sees and trades them: getBalances counts the leaves, and placeOrder takes from them.
//
// Each site has its own engine and review, over its own records, and whose each of their leaf
// commands is comes from that site's side (src/site-context.js): the site's until the person
// approves, then the person's for as long as what they approved runs.
// The engine asks the leaf library through `leaves.runUser` (the popup's `default.leaf`), BTC
// over the Bitcoin ark's Lightning (`default.ark`), and reads the relay, the makers and the
// chain as the popup does. Its records are kept in chrome.storage under `ext.siteTrade`. An
// order that rests is placed from leaves and listed on the relay by leaf-trade.js's listing,
// which runs after every sync of the leaf wallet in either mode.

import { createEngine } from '../vendor/user-trade.js';
import { makeSiteOrders } from '../vendor/site-orders.js';
import * as seqob from '../vendor/seqob.js';
import * as leaves from './leaves.js';
import * as R from './leaf-orders.js';
import * as A from './assets.js';
import * as dm from './default-mode.js';
import { BASE, ESPLORA, USER_PAIRS_URL, LEAF_MAKERS } from './config.js';
import { stGet, stSet, fmtAtoms } from './util.js';
import { toWire, fromWire } from './wire.js';
import { walletGeneration, walletGuard } from './wallet-lifecycle.js';
import * as personalOrders from './leaf-orders.js';
import * as personalResting from './leaf-resting.js';
import * as lnCache from './ln-sum-cache.js';
import { walletTag } from './mode.js';
const activeWalletTag = () => walletTag();
import * as engineMod from './engine.js';
import { servedPairs, supervisedAssets } from './leaf-profiles.js';
import { chainGenesis } from './chain-genesis.js';
import { siteSide, keptSide, siteTag, keptRecords, sitesWithRecords, recordedElsewhere, reviewLeaves } from './site-context.js';
import { makeOnchainDeps } from './onchain-hook.js';
import { anchorDepth } from '../vendor/default-arca.js';
import { walletStopped } from './wallet-stopped.js';

// The kit wallet's own balances, for the figures.
async function engineBalances() { const b = await engineMod.balances(); return { seq: b.seq, btc: b.btc }; }

const STORE_KEY = 'ext.siteTrade';
const READ_TIMEOUT_MS = 20_000;
const RELAY = BASE + '/seqob';

// A synchronous store over chrome.storage, as the engine reads and writes it: loaded once,
// each write kept in memory and saved in order. `flushStore` awaits the latest write and
// rejects if durable storage failed (used before broadcasting an on-chain fill).
let mem = null, saving = Promise.resolve(), lastSave = Promise.resolve();
async function store() {
  if (!mem) mem = (await stGet('local', STORE_KEY)) || {};
  return {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null),
    setItem: (k, v) => {
      mem[k] = String(v);
      const snap = { ...mem };
      const write = saving.then(() => stSet('local', STORE_KEY, snap));
      lastSave = write;
      saving = write.catch(() => {});
    },
  };
}
const flushStore = () => lastSave;

async function fetchJson(url, init) {
  const r = await fetch(url, init ? { ...init, headers: { 'content-type': 'application/json' } } : { cache: 'no-store', signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j?.error || ('HTTP ' + r.status)); e.status = r.status; e.body = j; throw e; }
  return j;
}
async function relayPairBook(base, quote) {
  const get = async (b, q) => {
    const r = await fetch(`${RELAY}/v1/market/${b}/${q}/orderbook`, { cache: 'no-store', signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.offers || []).map((o, i) => { const raw = JSON.parse(JSON.stringify(o)); seqob.normRelayOffer(o); return { ...o, _verified: seqob.verifyOffer(o), _relayJson: raw, _status: (j.statuses || [])[i] || null }; });
  };
  const [a, b] = await Promise.all([get(base, quote), get(quote, base).catch(() => [])]);
  const seen = new Set();
  return [...a, ...b].filter((o) => { const k = (o.maker_pubkey || '') + ':' + (o.offer_id || ''); if (seen.has(k)) return false; seen.add(k); return true; });
}

let pairs = null, pairsAt = 0, genesis = null, arkUp = false, sup = [], supAt = 0, leafInfo = null;
let onchainHandler = null;
export function setOnchain(fn) { onchainHandler = typeof fn === 'function' ? fn : null; }
export const arkBtcFor = (tag) => new Proxy({}, {
  get: (_, method) => async (arg) => {
    const guard = walletGuard(walletGeneration());
    return fromWire(await dm.arkLightning(String(method), toWire(arg), { tag, guard }));
  },
});

// One trade engine and one order review for each site, each over its own records and asking the
// leaf library through its own side (src/site-context.js): what one site's engine asks is that site's
// (a quote, its orders, what it can spend) or the person's (what they approved for it, for as long
// as it runs), never another site's. The engine guards a trade from being moved on twice only within
// itself, so no two engines share records: each site's are kept under its own tag. The records kept
// before each site had its own (under the wallet's tag alone) are served by one more engine, `kept`,
// as long as they are there: it follows their trades, lists their orders and takes them back.
const sites = new Map();     // origin -> { side, engine, orders }
let kept;                    // the engine over the records kept before, null when there are none
const owners = new Map();    // a quote's id -> the engine and review that made it
let base = null;             // { st, tag }

// `walletTag`: the wallet's tag; `tag`: this engine's and review's (the site's, or the wallet's alone
// for the records kept before).
function makeTrades(st, walletTag, tag, side) {
  const arkBtc = arkBtcFor(walletTag);
  let onchainDeps = null, onchainDepsFor = null;
  const engine = createEngine({
    leaves: side.leaves,
    fetchJson,
    makers: () => LEAF_MAKERS,
    relayBook: (pay, receive) => relayPairBook(receive, pay),
    relayFills: async (pay, receive) => {
      const get = async (b, q) => { const r = await fetch(`${RELAY}/v1/market/${b}/${q}/fills?limit=500`, { cache: 'no-store' }); return r.ok ? ((await r.json()).fills || []) : []; };
      const [a, b] = await Promise.all([get(receive, pay).catch(() => []), get(pay, receive).catch(() => [])]);
      return [...a, ...b];
    },
    outputValue: async (txid, vout) => {
      const r = await fetch(`${ESPLORA}/tx/${txid}`, { cache: 'no-store' }); if (!r.ok) return null;
      const o = ((await r.json()).vout || [])[vout]; return o && o.value != null ? String(o.value) : null;
    },
    admitted: async () => {
      if (!pairs || Date.now() - pairsAt > 300_000) { try { pairs = await (await fetch(USER_PAIRS_URL, { cache: 'no-store' })).json(); pairsAt = Date.now(); } catch { pairs = pairs || { chains: {} }; } }
      if (!genesis) genesis = await chainGenesis({ esplora: ESPLORA, info: () => leaves.runAny('info') });
      // Which assets the operator supervises, read behind the quote (never in its way) and kept.
      if (Date.now() - supAt > 300_000) { supAt = Date.now(); leaves.runAny('info').then((i) => { leafInfo = i; sup = supervisedAssets(i); }, () => { supAt = 0; }); }
      return { pairs: servedPairs(pairs, sup), genesis };
    },
    get btc() { return arkUp ? arkBtc : null; },
    get onchain() {
      if (!onchainHandler) return null;
      if (onchainDepsFor !== onchainHandler) {
        const handler = onchainHandler;
        onchainDepsFor = handler;
        onchainDeps = makeOnchainDeps({
          ask: async (method, params) => {
            const generation = walletGeneration();
            if (walletTag !== ((await activeWalletTag()) || 'default')) throw walletStopped();
            return await handler(method, params, walletGuard(generation));
          },
          flush: flushStore,
          depth: () => anchorDepth(leafInfo),
        });
      }
      return onchainDeps;
    },
    // What the wallet shows it holds of an asset, so one held but not payable yet reads as not
    // ready, never as none; and a sync of the leaf host at once, which boards coins on the chain.
    held: async (a) => {
      const f = await figures(await engineBalances(), false).catch(() => ({ total: {} }));
      return BigInt((f.total || {})[a] || 0);
    },
    prepare: () => { leaves.hostOp('syncSoon').catch(() => {}); },
    store: st, tag: () => tag,
    log: (...a) => console.log(...a),
  });
  const orders = makeSiteOrders({
    engine, store: st, tag: () => tag,
    // The library's orders another review records are never this review's to take for a placement.
    leaves: reviewLeaves(side, () => recordedElsewhere(Object.keys(mem || {}), (k) => st.getItem(k), walletTag, tag),
      async () => [...await personalOrders.orderRecords(), ...await personalResting.records()],
      tag === walletTag ? null : tag.slice(siteTag(walletTag, '').length),
      () => { try { return JSON.parse(st.getItem('swk.siteorders.' + tag) || '{}'); } catch { return {}; } }),
    assetMeta: (h) => A.assetMeta(h),
    fmtAtoms: (atoms, p) => fmtAtoms(atoms, p),
    log: (...a) => console.log(...a),
  });
  return { side, engine, orders };
}
// Another wallet opened (or this one removed): its records are another's.
export async function reset() { sites.clear(); kept = undefined; owners.clear(); base = null; mem = null; lastSave = Promise.resolve(); genesis = null; sup = []; supAt = 0; leafInfo = null; }

async function fresh() {
  const tag = (await walletTag()) || 'default';
  if (base && base.tag !== tag) await reset();
  if (!base) base = { st: await store(), tag };
  try { arkUp = await dm.arkIsOpen(); } catch { arkUp = false; }
  return base;
}
async function forSite(origin) {
  const b = await fresh();
  const key = String(origin || '');
  let s = sites.get(key);
  if (!s) { s = makeTrades(b.st, b.tag, siteTag(b.tag, key), siteSide(key, leaves.runUser)); sites.set(key, s); }
  return s;
}
async function keptTrades() {
  const b = await fresh();
  if (kept === undefined) kept = keptRecords(b.st, b.tag) ? makeTrades(b.st, b.tag, b.tag, keptSide(leaves.runUser)) : null;
  return kept;
}
// A site's request into one engine: its own, or (`kept`) the one over the records kept before.
const asking = (t, origin, f) => (t === kept ? t.side.asking(origin, f) : t.side.asking(f));

// -> { id, display } for the approval window.
export async function quote(params, origin) {
  const s = await forSite(origin);
  const q = await s.side.asking(() => s.orders.quote(params, origin));
  if (q && q.id != null) owners.set(q.id, s);
  return q;
}
export async function drop(id) { const o = owners.get(id); owners.delete(id); if (o) o.orders.drop(id); }
// Settles an approved order; an order that rests is handed to the listing of orders placed
// from leaves (leaf-trade.js progressOrders), which posts it once it rests. The whole of it is the
// person's, the engine's confirmation included for as long as it goes on (its hold).
export async function confirm(id, origin) {
  const s = owners.get(id) || (await forSite(origin));
  owners.delete(id);
  const r = await s.side.approving(() => s.orders.confirm(id));
  if (r.order) {
    const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    await R.rememberOrder({ order: r.order, origin, offer_id: hex(crypto.getRandomValues(new Uint8Array(16))), amount: null, at: Date.now() });
  }
  return r;
}
// A site's orders and trades: those of its own engine, and those kept before.
export async function orders(origin) {
  const s = await forSite(origin);
  s.orders.follow().catch(() => {});
  const mine = await s.side.asking(() => s.orders.orders(origin));
  const k = await keptTrades();
  if (!k) return mine;
  const old = await asking(k, origin, () => k.orders.orders(origin)).catch(() => ({ orders: [], trades: [] }));
  return { orders: [...(mine.orders || []), ...(old.orders || [])], trades: [...(mine.trades || []), ...(old.trades || [])] };
}
export async function quoteCancel(params, origin) {
  const s = await forSite(origin);
  let q, by = s;
  try { q = await s.side.asking(() => s.orders.quoteCancel(params, origin)); } catch (e) {
    const k = /no such order of this site/.test(String(e && e.message)) ? await keptTrades() : null;
    if (!k) throw e;
    q = await asking(k, origin, () => k.orders.quoteCancel(params, origin));
    by = k;
  }
  if (q && q.id != null) owners.set(q.id, by);
  return q;
}
export async function confirmCancel(id) {
  const o = owners.get(id);
  owners.delete(id);
  if (!o) throw new Error('this request has expired');
  return await o.side.approving(() => o.orders.confirmCancel(id));
}
// Moves open site trades on (called after each leaf sync and on the minute alarm): those of every
// site with records, whether or not it has asked anything since the service worker started, and
// those kept before.
export async function follow() {
  const b = await fresh();
  if (!leafInfo) { try { leafInfo = await leaves.runAny('info'); } catch {} }
  for (const origin of sitesWithRecords(Object.keys(mem || {}), b.tag)) await forSite(origin);
  const k = await keptTrades();
  for (const s of [...sites.values(), ...(k ? [k] : [])]) await s.orders.follow().catch(() => {});
}

// What of each Sequentia asset the wallet holds as leaves and can spend now, as the leaf host
// last reported it (getBalances' `leaves`).
export async function leafBalances() {
  const sum = await leaves.leafSum().catch(() => null);
  const out = {};
  if (!sum || !sum.perAsset) return out;
  for (const [a, v] of Object.entries(sum.perAsset)) {
    const n = BigInt(v || 0) - BigInt((sum.arriving || {})[a] || 0);
    if (n > 0n) out[a] = n.toString();
  }
  return out;
}

// getBalances' one figure per asset wherever it is held (`total`: the chain, leaves and
// Lightning; for BTC the chain, the Bitcoin ark and Lightning), what of it is arriving (held, not
// spendable yet), and, in developer mode, where each part is (`by_place`). Read from what the
// popup's figures read: the leaf host's last report, the ark's, Lightning's cached summary.
export async function figures(bal, developer) {
  const sum = (await leaves.leafSum().catch(() => null)) || {};
  const leafPer = sum.perAsset || {};
  const ark = (await dm.arkSum().catch(() => null)) || null;
  const lnKept = await lnCache.readCache((key) => stGet('local', key), await walletTag());
  const lnPer = (lnKept && lnKept.v && lnKept.v.perKind) || {};
  const keys = new Set(['BTC', ...Object.keys(bal.seq || {}), ...Object.keys(leafPer), ...Object.keys(lnPer)]);
  const total = {}, arriving = {}, byPlace = {};
  for (const k of keys) {
    const chain = BigInt(k === 'BTC' ? (bal.btc || 0) : ((bal.seq || {})[k] || 0));
    const lv = k === 'BTC' ? 0n : BigInt(leafPer[k] || 0);
    const ln = BigInt((lnPer[k] && lnPer[k].units) || 0);
    const ak = k === 'BTC' && ark ? BigInt(ark.total || 0) : 0n;
    const t = chain + lv + ln + ak;
    if (t <= 0n && k !== 'BTC') continue;
    total[k] = t.toString();
    const arr = k === 'BTC' ? BigInt((ark && ark.arriving) || 0) : BigInt((sum.arriving || {})[k] || 0);
    if (arr > 0n) arriving[k] = arr.toString();
    if (developer) byPlace[k] = { chain: chain.toString(), leaves: lv.toString(), lightning: ln.toString(), ark: ak.toString() };
  }
  return developer ? { total, arriving, by_place: byPlace } : { total, arriving };
}

// What a trade can pay from now, per asset (getBalances' `spendable`): the leaves the engine can
// spend, and BTC on the Bitcoin ark, less what is still arriving there.
// `origin`: the site asking (getBalances), whose reads they are.
export async function spendable(origin = null) {
  const out = {};
  if (origin) { try { const s = await forSite(origin); for (const [a, v] of await s.side.asking(() => s.engine.spendable())) if (v > 0n) out[a] = v.toString(); } catch {} }
  try { const ark = await dm.arkSum(); const v = BigInt((ark && ark.total) || 0) - BigInt((ark && ark.arriving) || 0); if (v > 0n) out.BTC = v.toString(); } catch {}
  return out;
}
