import { boundedFetch, abortable } from './trade-lifecycle.js';
// Trades started in the popup's Trade tab, followed whether the popup is open or not
// (sequentia-extension#94).
//
// The popup's composer (vendor/user-composer.js) keeps each trade's record in the extension's
// localStorage (`swk.usertrade.<wallet tag>`) and moves it on (vendor/user-trade.js `advance`):
// renewing a maker's invoice, handing an acceptance or a preimage over, settling, returning. It did
// that only while it was open, so a trade sat still from the moment the popup closed until it opened
// again. The same records are now followed in the background by the same engine, in the offscreen
// document (which shares the popup's localStorage; a service worker has none), on the service
// worker's alarm and kicks (src/bg-trades.js).
//
// One follower per wallet at a time: the Web Lock `followLock(tag)`, which every page of the
// extension shares and which the browser lets go of when the page holding it closes.
//   - The popup holds it for as long as its composer is open for that wallet (`holdFollow`), and
//     follows as it always did; its own quote or confirmation goes first (the engine's `asked`).
//   - A background pass (`makeFollower`) takes it only when it is free (`ifAvailable`): with the
//     popup following, the pass moves nothing. Between two trades it lets go as soon as the popup
//     asks for it (`waits`), so a popup opening mid-pass takes over after one trade at most.
//
// Every command a background pass asks carries the wallet it was started for ({ tag, token }); the
// service worker answers it only while that wallet is open and unlocked, with the same operator, in
// the same unlocked session (src/bg-trades.js `gate`). After a lock, a wallet made or removed, or an
// operator changed, every command is refused before it is sent (src/wallet-stopped.js), and the pass
// stops at its next trade.

import { tradeNeedsFollow } from '../vendor/user-trade.js';
import { followFast, FOLLOW_SLOW_MS } from '../vendor/user-composer.js';
import * as seqob from '../vendor/seqob.js';
import { anchorDepth, vestingFor } from '../vendor/default-arca.js';
import { createMoveLedger } from '../vendor/trade-chain.js';
import { BASE, ESPLORA, USER_PAIRS_URL, LEAF_MAKERS } from './config.js';
import { chainGenesis } from './chain-genesis.js';
import { servedPairs, supervisedAssets } from './leaf-profiles.js';
import { toWire, fromWire } from './wire.js';
import { makeRestrictedDeps } from './restricted-hook.js';
import { makeOnchainDeps } from './onchain-hook.js';
import { walletStopped, isWalletStopped, WALLET_STOPPED_CODE } from './wallet-stopped.js';

// The engine's own key for a wallet's trade records (vendor/user-trade.js TRADES_KEY and its tag).
export const tradesKey = (tag) => 'swk.usertrade.' + String(tag);
// The Web Lock whose holder alone moves a wallet's trades on.
export const followLock = (tag) => 'ambra.userTrades.' + String(tag);
// How often a background pass comes back while a trade is open: the composer's own pace
// (`ctx.followMs` and FOLLOW_SLOW_MS): every few seconds while a person would watch it move
// (followFast), every half minute after.
export const FOLLOW_FAST_MS = 4000;
export { FOLLOW_SLOW_MS };

const READ_TIMEOUT_MS = 20_000;
const INFO_MS = 60_000;
const PAIRS_MS = 300_000;

// Whether a page or a pass waits for the lock `name` (the popup opening while a pass runs).
export async function waits(locks, name) {
  try { const q = await locks.query(); return (q.pending || []).some((l) => l && l.name === name); } catch { return false; }
}

// The popup's claim on following `tag`'s trades: asked for when its composer opens for that wallet,
// held until `release` (another wallet, a lock, the popup closing). `held` says whether it is held
// now; `onHeld` is told once it is.
export function holdFollow(locks, tag, { onHeld = null } = {}) {
  let held = false, done = false, letGo = () => {};
  if (!tag || !locks || typeof locks.request !== 'function') {
    // No Web Locks (never in a browser that runs the extension): no background pass runs either
    // (makeFollower), so the popup follows alone, as it did before.
    return { get held() { return !done; }, release() { done = true; } };
  }
  const until = new Promise((r) => { letGo = r; });
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  Promise.resolve(locks.request(followLock(tag), ac ? { signal: ac.signal } : {}, () => {
    if (done) return undefined;
    held = true;
    try { if (onHeld) onHeld(); } catch {}
    return until;
  })).catch(() => {}).finally(() => { held = false; });
  return {
    get held() { return held && !done; },
    release() {
      if (done) return;
      done = true; held = false; letGo();
      try { if (ac) ac.abort(); } catch {}
    },
  };
}

// The engine the popup's composer is given: the engine itself, bound to one wallet (`life`), which
// moves trades on only while the popup holds the follow (`hold`), and is silent once its composer
// is let go of (`life.alive` false: another wallet, a lock): no record of the wallet it was opened
// for is drawn, said or moved on after it. `started()` is told when a trade is confirmed.
export function popupEngine(engine, { hold, life, started = () => {} }) {
  const alive = () => !!(life && life.alive);
  const run = work => life.run ? life.run(work) : work();
  return {
    ...engine,
    records: () => (alive() ? engine.records() : []),
    resume: async () => (alive() && hold && hold.held ? run(() => engine.resume()) : []),
    advance: async (rec) => (alive() && hold && hold.held ? run(() => engine.advance(rec)) : rec),
    confirm: async (...a) => {
      if (!alive()) throw walletStopped();
      try { started(); } catch {}
      try { return await run(() => engine.confirm(...a)); } finally { try { started(); } catch {} }
    },
  };
}

// The deps the trade engine is given in the background, for `wallet` ({ tag, token }): every read
// and step of the wallet's own is asked of the service worker (`ask(op, payload)`: 'leaf' a command
// of the leaf library, 'ark' a method of the Bitcoin ark's Lightning, 'context' what the composer
// reads from the popup's figures), which answers only for that wallet; the relay, the makers and the
// chain are read here, as the popup reads them. -> { deps, refresh(assets) }: `refresh` reads the
// context again before a pass (the figures, the prices, whether the Bitcoin ark is open).
export function backgroundDeps(wallet, { ask, store, fetchFn = (...a) => fetch(...a), locks = null, now = () => Date.now(), log = () => {} }) {
  let passSignal = new AbortController().signal;
  fetchFn = boundedFetch(fetchFn, () => passSignal);
  const RELAY = BASE + '/seqob';
  const timeout = () => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(READ_TIMEOUT_MS) : undefined);
  const leaf = (command, args) => ask('leaf', { command: String(command), args: args || {} });
  // As the popup's (fetchJsonOnce): the parsed JSON of a GET or a POST, throwing on an HTTP error.
  // A POST hands something of the wallet's to a maker (an acceptance, a lock, a release): it goes
  // only once the service worker says the wallet is still the one open and unlocked.
  async function fetchJson(url, init) {
    if (init) await ask('check', {});
    const r = await fetchFn(url, init ? { ...init, headers: { 'content-type': 'application/json' } } : { cache: 'no-store', signal: timeout() });
    const j = await r.json().catch(() => ({}));
    if (init) await ask('check', {});
    if (!r.ok) { const e = new Error(j?.error || ('HTTP ' + r.status)); e.status = r.status; e.body = j; throw e; }
    return j;
  }
  async function relayPairBook(base, quote) {
    const get = async (b, q) => {
      const r = await fetchFn(`${RELAY}/v1/market/${b}/${q}/orderbook`, { cache: 'no-store', signal: timeout() });
      if (!r.ok) return [];
      const j = await r.json();
      return (j.offers || []).map((o, i) => { const raw = JSON.parse(JSON.stringify(o)); seqob.normRelayOffer(o); return { ...o, _verified: seqob.verifyOffer(o), _relayJson: raw, _status: (j.statuses || [])[i] || null }; });
    };
    const [a, b] = await Promise.all([get(base, quote), get(quote, base).catch(() => [])]);
    const seen = new Set();
    return [...a, ...b].filter((o) => { const k = (o.maker_pubkey || '') + ':' + (o.offer_id || ''); if (seen.has(k)) return false; seen.add(k); return true; });
  }
  let pairs = null, pairsAt = 0, genesis = null, sup = [], info = null, infoAt = 0;
  async function leafInfo() {
    if (!info || now() - infoAt > INFO_MS) { info = await leaf('info'); infoAt = now(); }
    return info;
  }
  // What the popup reads from its own figures, read again before each pass.
  let ctx = { ark: false, held: {}, vesting: [], prices: {}, restricted: {} };
  async function refresh(assets = []) {
    const c = await ask('context', { assets: [...new Set(assets)] });
    ctx = { ark: !!(c && c.ark), held: (c && c.held) || {}, vesting: (c && Array.isArray(c.vesting)) ? c.vesting : [], prices: (c && c.prices) || {}, restricted: (c && c.restricted) || {} };
    try { sup = supervisedAssets(await leafInfo()); } catch (e) { if (isWalletStopped(e)) throw e; }
  }
  // Writes from a pass are gated on its live signal: once stopped (lock, wallet switch, SW restart)
  // an unwinding engine step cannot overwrite persisted trade records.
  const liveStore = {
    getItem: (k) => store.getItem(k),
    setItem: (k, v) => { if (passSignal.aborted) throw walletStopped(); store.setItem(k, v); },
    removeItem: (k) => { if (passSignal.aborted) throw walletStopped(); if (typeof store.removeItem === 'function') store.removeItem(k); },
  };
  // The trade's BTC is paid and received on the Bitcoin ark (BigInt crosses as { $big }).
  const arkBtc = new Proxy({}, { get: (_, method) => async (arg) => fromWire(await ask('ark', { method: String(method), args: toWire(arg) })) });
  const deps = {
    leaves: { command: leaf },
    fetchJson,
    makers: () => LEAF_MAKERS,
    relayBook: (pay, receive) => relayPairBook(receive, pay),
    relayFills: async (pay, receive) => {
      const get = async (b, q) => { const r = await fetchFn(`${RELAY}/v1/market/${b}/${q}/fills?limit=500`, { cache: 'no-store' }); return r.ok ? ((await r.json()).fills || []) : []; };
      const [a, b] = await Promise.all([get(receive, pay).catch(() => []), get(pay, receive).catch(() => [])]);
      return [...a, ...b];
    },
    outputValue: async (txid, vout) => {
      const r = await fetchFn(`${ESPLORA}/tx/${txid}`, { cache: 'no-store' }); if (!r.ok) return null;
      const o = ((await r.json()).vout || [])[vout]; return o && o.value != null ? String(o.value) : null;
    },
    admitted: async () => {
      if (!pairs || now() - pairsAt > PAIRS_MS) {
        try { const r = await fetchFn(USER_PAIRS_URL, { cache: 'no-store', signal: timeout() }); if (r.ok) { pairs = await r.json(); pairsAt = now(); } } catch {}
        pairs = pairs || { chains: {} };
      }
      if (!genesis) genesis = await chainGenesis({ esplora: ESPLORA, fetchFn, info: () => leafInfo() });
      return { pairs: servedPairs(pairs, sup), genesis };
    },
    // As the popup's: atoms of `receive` an atom of `pay` is worth on the price feed, or null.
    fairRate: (pay, receive) => {
      const a = ctx.prices[pay], b = ctx.prices[receive];
      if (!a || !b || !(a.price > 0) || !(b.price > 0) || a.precision == null || b.precision == null) return null;
      return (a.price / b.price) * Math.pow(10, b.precision - a.precision);
    },
    // A trade that changed what the wallet holds: the popup, if open, reads its balance again.
    changed: (rec) => { Promise.resolve(ask('changed', { id: rec && rec.id, state: rec && rec.state })).catch(() => {}); },
    btcAtAddress: async () => BigInt((await ask('btcAtAddress', {})) || 0),
    btcMove: (sats) => { Promise.resolve(ask('btcMove', { sats: String(sats) })).catch(() => {}); },
    held: async (a) => BigInt((ctx.held || {})[a] || 0),
    vesting: (a) => vestingFor(ctx.vesting, a),
    prepare: () => { Promise.resolve(ask('prepare', {})).catch(() => {}); },
    get btc() { return ctx.ark ? arkBtc : null; },
    onchain: makeOnchainDeps({
      ask: (method, params) => ask('onchain', { method, params }),
      fetchFn,
      depth: () => anchorDepth(info),
    }),
    anchorDepth: () => anchorDepth(info),
    // A trade paid with money moved in counts the move's fee, followed here as in the popup.
    movedFees: createMoveLedger({ store: liveStore, tag: () => wallet.tag, now }).movedFees,
    store: liveStore, tag: () => wallet.tag,
    now, log,
  };
  // A restricted asset's trade followed here goes on as in the popup, its wallet side asked of the
  // service worker through the same gate as every other command of a pass.
  deps.restricted = makeRestrictedDeps({
    ask: (method, params) => ask('restricted', { method, params }),
    assets: () => ctx.restricted,
    name: (h) => (ctx.restricted[h] && ctx.restricted[h].ticker) || String(h).slice(0, 8),
    relayBook: relayPairBook, relayBase: () => RELAY, fetchFn,
    pairs: () => pairs && servedPairs(pairs, sup), genesis: () => genesis,
    held: (a) => deps.held(a), depth: () => anchorDepth(info), now,
  });
  if (locks) deps.locks = locks;
  return { deps, refresh, setSignal: signal => { passSignal = signal; } };
}

// The offscreen document's side of a pass's command: `send(msg)` carries it to the service worker
// (chrome.runtime.sendMessage), whose answer is { ok, value } or { ok: false, error }
// (src/bg-trades.js answerWire). A refusal comes back as the library gave it (its words, its kind,
// its code), since the engine reads them; the wallet stopped, as src/wallet-stopped.js.
export function askThrough(send) {
  return async (wallet, op, payload) => {
    let r;
    try { r = await send({ scope: 'utrade-ask', op, wallet, ...(payload || {}) }); } catch (e) {
      throw new Error('the wallet did not answer: ' + String((e && e.message) || e));
    }
    if (!r) throw new Error('the wallet did not answer');
    if (r.ok) return r.value;
    const x = r.error || {};
    if (x.code === WALLET_STOPPED_CODE) throw walletStopped();
    const e = new Error(x.message || 'the wallet refused');
    for (const k of ['kind', 'code', 'status', 'asset', 'release']) if (x[k] !== undefined && x[k] !== null) e[k] = x[k];
    throw e;
  };
}

// The background follower: one engine for the wallet it was last asked to follow, and one pass of
// it at a time over that wallet's open trades, under the follow lock. `ask(wallet, op, payload)`
// carries a command to the service worker; `depsOf(wallet, ask)` makes the engine's deps.
export function makeFollower({ createEngine, ask, depsOf, locks, now = () => Date.now(), log = () => {} }) {
  let cur = null;   // { wallet, alive, engine, refresh }
  function bound(wallet) {
    if (cur && (cur.wallet.tag !== wallet.tag || cur.wallet.token !== wallet.token)) { cur.alive = false; cur.controller?.abort(); cur = null; }
    if (cur) return cur;
    const b = { wallet: { tag: String(wallet.tag), token: String(wallet.token) }, alive: true, controller: new AbortController(), engine: null, refresh: null };
    const live = () => b.alive && cur === b;
    // Nothing is asked for a wallet let go of, and the first refusal for a stopped wallet lets go of it.
    const askFor = async (op, payload) => {
      if (!live()) throw walletStopped();
      try { const value = await ask(b.wallet, op, payload); if (!live()) throw walletStopped(); return value; } catch (e) { if (isWalletStopped(e)) { b.alive = false; b.controller?.abort(); } throw e; }
    };
    const made = depsOf(b.wallet, askFor);
    b.setSignal = made.setSignal || (() => {});
    b.setSignal(b.controller.signal);
    b.engine = createEngine(made.deps);
    b.refresh = made.refresh || (async () => {});
    b.live = live;
    cur = b;
    return b;
  }
  // One pass: -> { ran, why, moved, open, fast }. `why`: 'held' (the popup, or another pass, follows),
  // 'done', 'yielded' (the popup asked for the lock), 'stopped' (the wallet is no longer open).
  async function pass(wallet) {
    if (!wallet || !wallet.tag || !wallet.token) return { ran: false, why: 'no-wallet', moved: 0, open: 0, fast: false };
    if (!locks || typeof locks.request !== 'function') return { ran: false, why: 'no-locks', moved: 0, open: 0, fast: false };
    const b = bound(wallet);
    const name = followLock(b.wallet.tag);
    const openNow = () => b.engine.records().filter((r) => tradeNeedsFollow(r, now()));
    const res = await locks.request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) return null;
      const { signal } = b.controller;
      const open = openNow();
      if (!open.length) return { ran: true, why: 'done', moved: 0 };
      if (!b.live()) return { ran: true, why: 'stopped', moved: 0 };
      try {
        const assets = ['BTC'];
        for (const r of open) if (r.ticket) assets.push(r.ticket.payAsset, r.ticket.receiveAsset);
        await abortable(() => b.refresh(assets.filter(Boolean)), signal);
      } catch (e) {
        if (isWalletStopped(e)) return { ran: true, why: 'stopped', moved: 0 };
        log('[trades] context not read:', e && e.message);
      }
      let moved = 0;
      for (const id of open.map((r) => r.id)) {
        if (!b.live()) return { ran: true, why: 'stopped', moved };
        if (await waits(locks, name)) return { ran: true, why: 'yielded', moved };
        const rec = b.engine.records().find((x) => x.id === id);
        if (!rec || !tradeNeedsFollow(rec, now())) continue;
        try { await abortable(() => b.engine.advance(rec), signal); moved++; } catch (e) {
          if (isWalletStopped(e) || !b.live()) return { ran: true, why: 'stopped', moved };
          log('[trades] not moved on:', id, e && e.message);
        }
      }
      return { ran: true, why: b.live() ? 'done' : 'stopped', moved };
    });
    const open = openNow();
    return { ...(res || { ran: false, why: 'held', moved: 0 }), open: open.length, fast: followFast(open, now()) };
  }
  // A lock, another wallet: the engine is let go of; a pass under way stops at its next trade.
  function stop() { if (cur) { cur.alive = false; cur.controller?.abort(); cur = null; } }
  return { pass, stop, wallet: () => (cur ? { ...cur.wallet } : null) };
}
