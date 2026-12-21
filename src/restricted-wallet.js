// The service worker's side of the default composer's restricted-asset trades
// (sequentia-extension#207): what the web wallet's page does for them (its restrictedHost and
// restrictedDeps), done where the keys are. A trade is built, checked and signed here by the web
// wallet's own modules (vendor/restricted-host.js, vendor/restricted-trade.js); the popup and the
// background follower send the relay's signed offer and get back a txid, never a key, and there is
// no request that signs bytes or a digest a caller chose.
//
// A trade goes out in two requests, so its txid is in the trade's record before the broadcast:
// 'take' builds, checks and signs it and answers its txid, holding it; 'send' broadcasts it. One
// held and not sent in SEND_WITHIN_MS is dropped, unsent.
//
// Every request names its wallet through `guard`: once that wallet is locked, left or changed,
// nothing more is read for it, signed or broadcast.

import { makeRestrictedHost } from '../vendor/restricted-host.js';
import { takeDvP, takeGated, restrictedEntries, approvalCard, TRADE_VBYTES } from '../vendor/restricted-trade.js';
import { tradeAnchorFinal } from '../vendor/trade-finality.js';
import { DEFAULT_WORDS, moveOutMinutes, anchorDepth, vestingShort } from '../vendor/default-arca.js';
import * as seqob from '../vendor/seqob.js';
import { leafPerAsset } from './balance-view.js';
import { walletStopped, isWalletStopped } from './wallet-stopped.js';
import { fmtAtoms } from './util.js';
import { OPENAMP, ESPLORA, BASE, ARCA, DEFAULT_FEERATE, EXCHANGE_RATE_SCALE } from './config.js';

export const SEND_WITHIN_MS = 60_000;
export const MOVE_WAIT_MS = 45 * 60_000;
export const KEEP_ON_CHAIN_MS = 15 * 60_000;
export const READ_TIMEOUT_MS = 20_000;
// How often a request in flight looks at whether its wallet is still the open one.
export const GUARD_POLL_MS = 500;
// A coin a trade sent is kept out of the next trade's picks until the wallet's own list no longer
// has it; one the policy server never answered for is let go after this, should the list keep it.
export const SPENT_HOLD_MS = 15 * 60_000;
const MOVES_UNDER_WAY = ['waiting', 'in_round', 'unlocking'];

const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };
const HEX64 = /^[0-9a-f]{64}$/;

// Whether a record of the policy server's asset list is one it co-signs (the web wallet's rule).
export const isCosigned = (a) => !!a && (!a.enforcement || a.enforcement === 'cosign');
const contractOf = (a) => {
  const c = a && a.contract;
  if (typeof c !== 'string') return c || {};
  try { return JSON.parse(c) || {}; } catch { return {}; }
};
// The policy server an offer names: only this wallet's own.
export function policyBase(url) {
  if (!url) return OPENAMP;
  return String(url).replace(/\/+$/, '') === OPENAMP ? OPENAMP : null;
}
const refused = (message) => Object.assign(new Error(message), { kind: 'refused' });
// A refusal as it goes back over a message, with what the engine reads of it.
const wireError = (e) => ({ message: String((e && e.message) ?? e), ...(e && e.kind ? { kind: e.kind } : {}),
  ...(e && Array.isArray(e.coins) ? { coins: e.coins } : {}) });

// io: {
//   identity() -> { aid, xonly }; ownKey() -> the open wallet's enclave key; assets() -> the policy server's records { id: record };
//   balance(id) -> the enclave atoms; refreshBalances()
//   coins(), keyOrigin(), signPset(b64, check), enclaveSighash(...), signDigest(hex), receiveScript(),
//   scriptOf(address), isOwnAddress(address), freshAddress()
//   onchain(hex, guard) -> what the chain holds to spend; held() -> { hex: atoms } on the chain;
//   sync(); meta(hex) -> { ticker, precision, domain, entity }; feeRate(hex) (throws unpriced)
//   leaf(command, args, guard), leafSum(), chainFacts(guard), quietUntil(ms), isDefault()
//   courier(offer, atoms); fetchFn(url, init); now() }
export function makeRestrictedWallet(io) {
  const now = io.now || (() => Date.now());
  const fetchFn = io.fetchFn || ((...a) => fetch(...a));
  const spent = new Map();   // wallet key -> Map(outpoint -> { at, uncertain }): coins a send may have spent
  const outpoint = (c) => c.txid + ':' + c.vout;
  const pending = new Map();   // id -> { send, drop, done, guard }
  let seq = 0;
  let takes = Promise.resolve();   // one trade is built at a time: no coin is picked twice

  const check = (guard) => { if (!guard()) throw walletStopped(); };
  // The registered account, only while it is the open wallet's own: an identity kept from the
  // wallet before would have a purchase pay that wallet's enclave.
  const identity = () => {
    const id = io.identity();
    if (!id.aid || !id.xonly || id.xonly !== io.ownKey()) throw walletStopped();
    return id;
  };

  // One request, its body read, bounded: it ends at READ_TIMEOUT_MS, at the caller's own signal, and
  // once the wallet it was made for is locked, left or changed, whatever the fetch does with its
  // signal, so a stalled server never holds the trade queue. An end that is not an answer is not a
  // refusal: whether a broadcast it carried went out is not known.
  async function bounded(guard, url, init, read) {
    const ctl = new AbortController();
    let stop;
    const ended = new Promise((_, rej) => { stop = (why) => { ctl.abort(why); rej(why); }; });
    ended.catch(() => {});
    const timer = setTimeout(() => stop(Object.assign(new Error('timed out: ' + url), { name: 'TimeoutError' })), READ_TIMEOUT_MS);
    const watch = guard ? setInterval(() => { if (!guard()) stop(walletStopped()); }, GUARD_POLL_MS) : null;
    const outer = init && init.signal;
    const onOuter = () => stop(outer.reason || new Error('aborted'));
    if (outer) { if (outer.aborted) onOuter(); else outer.addEventListener('abort', onOuter, { once: true }); }
    try {
      if (guard && !guard()) throw walletStopped();
      return await Promise.race([ended, (async () => read(await fetchFn(url, { ...init, signal: ctl.signal })))()]);
    } finally {
      clearTimeout(timer);
      if (watch) clearInterval(watch);
      if (outer) outer.removeEventListener('abort', onOuter);
    }
  }
  async function esplora(path, guard) {
    return bounded(guard, ESPLORA + path, { cache: 'no-store' }, async (r) => {
      if (r.status === 404) return null;
      if (!r.ok) { const e = new Error('explorer: HTTP ' + r.status); e.status = r.status; throw e; }
      return r.json();
    });
  }
  async function fetchJson(url, init, guard) {
    return bounded(guard, url, init || { cache: 'no-store' }, async (r) => {
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { const e = new Error(j.error || j.reason || ('HTTP ' + r.status)); e.status = r.status; if (r.status === 403) e.kind = 'refused'; throw e; }
      return j;
    });
  }
  const info = async (guard) => { try { return await io.leaf('info', {}, guard); } catch (e) { if (isWalletStopped(e)) throw e; return null; } };

  function feeAtoms(hex, vbytes) {
    const rate = BigInt(io.feeRate(hex)), ref = BigInt(DEFAULT_FEERATE) * BigInt(vbytes) / 1000n;
    return (ref * BigInt(EXCHANGE_RATE_SCALE) + rate - 1n) / rate;
  }

  // The wallet's coins less those a send of this wallet may have spent that its own list still
  // names: the sync after a broadcast can come after the next trade is built. An entry goes once the
  // list no longer has the coin. A co-sign whose outcome is unknown (`uncertain`) also goes after
  // SPENT_HOLD_MS; one the policy server confirmed never expires on time.
  function unspent(coins) {
    const list = coins || [];
    const mine = spent.get(io.ownKey());
    if (!mine) return list;
    const have = new Set(list.map(outpoint));
    for (const [k, e] of mine) if (!have.has(k) || (e.uncertain && now() - e.at > SPENT_HOLD_MS)) mine.delete(k);
    if (!mine.size) spent.delete(io.ownKey());
    return list.filter((c) => !mine.has(outpoint(c)));
  }

  // The web wallet's host over this wallet, for one trade: every read of a key and every
  // signature asks `guard` first.
  function hostFor(guard) {
    const mine = (f) => (...a) => { check(guard); return f(...a); };
    return makeRestrictedHost({
      policyBase,
      finality: async (txid) => {
        const a = await bounded(guard, BASE + '/lsp/anchor?tx=' + encodeURIComponent(txid), { cache: 'no-store' }, async (r) => {
          if (!r.ok) throw new Error('trade finality: HTTP ' + r.status);
          return r.json();
        });
        return tradeAnchorFinal(a, anchorDepth(await info(guard)));
      },
      aid: mine(() => identity().aid),
      oampXonly: mine(() => identity().xonly),
      utxos: mine(() => unspent(io.coins())),
      keyOrigin: mine(() => io.keyOrigin()),
      sign: mine((b64) => io.signPset(b64, () => check(guard))),
      enclaveSighash: mine((...a) => io.enclaveSighash(...a)),
      signDigest: mine((d) => io.signDigest(d)),
      receiveScript: mine(() => io.receiveScript()),
      scriptOf: (a) => io.scriptOf(a),
      feeAtoms,
      esplora: (path) => esplora(path, guard),
      courier: async (offer, amount) => { check(guard); return io.courier(offer, amount); },
      fetchJson: (url, init) => fetchJson(url, init, guard),
      now: () => Math.floor(now() / 1000),
    });
  }

  // The offer as the relay served it, its maker's signature checked here, and the entry it makes:
  // the terms traded are the signed ones, whatever the caller's copy of the entry said.
  function entryOf({ raw, kind, status }) {
    const offer = JSON.parse(JSON.stringify(raw || {}));
    const relayJson = JSON.parse(JSON.stringify(offer));
    seqob.normRelayOffer(offer);
    const o = { ...offer, _verified: seqob.verifyOffer(offer), _relayJson: relayJson, _status: status || null };
    delete o.relayUrl; delete o._relay;
    const lc = (v) => String(v || '').toLowerCase();
    const base = lc((o.pair && (o.pair.base_asset || o.pair.baseAsset)) || o.base_asset || o.baseAsset);
    const quote = lc((o.pair && (o.pair.quote_asset || o.pair.quoteAsset)) || o.quote_asset || o.quoteAsset);
    const e = [...restrictedEntries([o], { payAsset: quote, receiveAsset: base }), ...restrictedEntries([o], { payAsset: base, receiveAsset: quote })]
      .find((x) => x.kind === kind);
    if (!e) throw refused('refused: the offer is not one its maker signed');
    return e;
  }

  // Builds, checks and signs the trade, and holds it unsent. -> { id, txid, ownInputs }
  function take({ kind, raw, status, receive, feeAsset, only }, guard) {
    const entry = entryOf({ kind, raw, status });
    return new Promise((answer, refuse) => {
      takes = takes.then(async () => {
        check(guard);
        const id = 'r' + (++seq) + '.' + now();
        let open, shut, txid = null, ownInputs, timer = null;
        const gate = new Promise((res, rej) => { open = res; shut = rej; });
        gate.catch(() => {});
        const host = hostFor(guard);
        const policy = host.policy;
        // The policy server broadcasts what it co-signs: nothing goes to it before 'send'.
        host.policy = (url) => {
          const p = policy(url);
          return { ...p, cosign: async (body) => {
            timer = setTimeout(() => shut(new Error('refused: the trade was not sent in time')), SEND_WITHIN_MS);
            answer({ id, txid, ownInputs });
            try { await gate; check(guard); } catch (e) { if (!isWalletStopped(e)) e.kind = 'refused'; throw e; } finally { clearTimeout(timer); }
            // From here the coins may be spent: held out of the next trade until the wallet's list
            // drops them, unless the policy server answers it refused them.
            const wallet = io.ownKey(), mine = spent.get(wallet) || new Map(), at = now();
            const marked = (ownInputs || []).map(outpoint);
            for (const k of marked) mine.set(k, { at, uncertain: true });
            spent.set(wallet, mine);
            try {
              const r = await p.cosign(body);
              for (const k of marked) { const e = mine.get(k); if (e) e.uncertain = false; }
              return r;
            } catch (e) {
              if (e && e.status >= 400 && e.status < 500) { for (const k of marked) mine.delete(k); if (!mine.size && spent.get(wallet) === mine) spent.delete(wallet); }
              throw e;
            }
          } };
        };
        const opts = { receive: big(receive), feeAsset, onTxid: (t, inputs) => { txid = t; ownInputs = inputs; } };
        const done = (async () => {
          try {
            if (only) host.onlyFrom(only);
            const r = entry.kind === 'gated' ? await takeGated(host, entry, opts) : await takeDvP(host, entry, opts);
            Promise.resolve().then(() => io.sync()).catch(() => {});
            Promise.resolve().then(() => io.refreshBalances()).catch(() => {});
            return r;
          } finally { host.releaseAll(); }
        })();
        pending.set(id, { done, guard, send: () => open(), drop: () => shut(new Error('refused: the trade was dropped')) });
        // The next trade is built once this one has ended, sent or not.
        await done.catch((e) => { pending.delete(id); refuse(e); });
      }).catch(refuse);
    });
  }

  async function send({ id }, guard) {
    const p = pending.get(id);
    if (!p) throw refused('refused: the trade was not sent in time');
    pending.delete(id);
    // A wallet stopped since: the trade is dropped, unsent.
    try { check(guard); check(p.guard); } catch (e) { p.drop(); throw e; }
    p.send();
    return await p.done;
  }

  // ---- the move to the chain (the web wallet's ensureOnChain) ----
  const amount = (hex, atoms) => fmtAtoms(atoms, io.meta(hex).precision || 0);
  const words = (hex, atoms) => amount(hex, atoms) + ' ' + io.meta(hex).ticker;
  const notEnough = (hex, atoms) => new Error(DEFAULT_WORDS.notEnough(amount(hex, atoms), io.meta(hex).ticker));
  const restricted = (hex) => isCosigned(io.assets()[hex]);
  async function tree(guard) {
    const balance = await io.leaf('balance', {}, guard);
    return { held: (hex) => big(leafPerAsset(balance)[hex]) };
  }
  // The moves out of the tree to this wallet's own addresses that are under way, of this asset.
  async function underWay(guard) {
    try { return ((await io.leaf('offboards', {}, guard)) || []).filter((o) => MOVES_UNDER_WAY.includes(o.state) && o.address && io.isOwnAddress(o.address)); }
    catch (e) { if (isWalletStopped(e)) throw e; return []; }
  }
  async function lacking(needs, guard) {
    const out = [];
    for (const n of needs || []) {
      if (!HEX64.test(n.hex) || restricted(n.hex)) continue;
      const have = big(await io.onchain(n.hex, guard));
      check(guard);
      if (have < big(n.atoms)) out.push({ hex: n.hex, atoms: big(n.atoms) - have, have, need: big(n.atoms) });
    }
    return out;
  }
  const leaveOnChain = () => Promise.resolve(io.quietUntil(now() + MOVE_WAIT_MS + KEEP_ON_CHAIN_MS)).catch(() => {});
  const minutesOf = (i, within) => {
    const f = (i && i.server_info && i.server_info.fills) || {};
    const u = (i && i.server_info && i.server_info.offboards) || {};
    return moveOutMinutes(within || f.round_interval_seconds, f.block_seconds, u.unlock_within_seconds || null) || 5;
  };

  async function moveQuote({ needs }, guard) {
    const missing = await lacking(needs, guard);
    if (!missing.length) return null;
    const fees = [];
    const facts = await io.chainFacts(guard);
    const i = facts && facts.open ? await info(guard) : null;
    if (facts && facts.open) {
      const address = io.freshAddress();
      for (const m of missing) {
        const served = ((i && i.server_info && i.server_info.assets) || []).find((a) => a && a.asset === m.hex);
        const amount = m.atoms < big(served && served.min_leaf) ? big(served.min_leaf) : m.atoms;
        const q = await io.leaf('offboard_quote', { asset: m.hex, amount: String(amount), address }, guard);
        fees.push({ asset: m.hex, atoms: String((q && q.fee && q.fee.amount) || 0) });
      }
    }
    return { fees, minutes: minutesOf(i) };
  }

  async function operatorFundable(hex, guard) {
    try {
      const j = await fetchJson(ARCA.server + '/v1/info', undefined, guard);
      const a = j && (j.assets || []).find((x) => x && x.asset === hex);
      return a && a.fundable != null ? BigInt(a.fundable) : null;
    } catch (e) { if (isWalletStopped(e)) throw e; return null; }
  }

  // Asks the moves `needs` wants. -> { done: true } when the chain holds them, else
  // { done: false, what, minutes }. A move under way counts and is never asked twice.
  async function moveStart({ needs }, guard) {
    const missing = await lacking(needs, guard);
    if (!missing.length) return { done: true };
    if (!(await io.isDefault())) throw notEnough(missing[0].hex, missing[0].atoms);
    const facts = await io.chainFacts(guard);
    if (!facts || !facts.open || facts.restoring) throw new Error(DEFAULT_WORDS.stillOpening);
    const t = await tree(guard);
    const lots = ((await io.leafSum()) || {}).vesting || [];
    for (const m of missing) {
      const v = vestingShort(lots, m.hex, m.need, m.have + t.held(m.hex));
      if (v && v.arriving) throw new Error(DEFAULT_WORDS.stillArriving(io.meta(m.hex).ticker));
      if (v) throw new Error(DEFAULT_WORDS.notVested(amount(m.hex, v.atoms), io.meta(m.hex).ticker, v.vests));
    }
    const under = await underWay(guard);
    const coming = (hex) => under.filter((o) => o.asset === hex).reduce((n, o) => n + big(o.amount), 0n);
    const i = await info(guard);
    const what = missing.map((m) => words(m.hex, m.atoms)).join(' and ');
    const rest = missing.map((m) => ({ ...m, atoms: m.atoms - coming(m.hex) })).filter((m) => m.atoms > 0n);
    for (const m of rest) {
      const served = ((i && i.server_info && i.server_info.assets) || []).find((a) => a && a.asset === m.hex);
      if (m.atoms < big(served && served.min_leaf)) m.atoms = big(served.min_leaf);
      // What the tree holds, what is arriving included: that settles first.
      if (t.held(m.hex) < m.atoms) throw notEnough(m.hex, m.atoms - t.held(m.hex));
    }
    const address = io.freshAddress();
    const quotes = [];
    for (const m of rest) {
      let q = null;
      try { q = await io.leaf('offboard_quote', { asset: m.hex, amount: String(m.atoms), address }, guard); }
      catch (e) {
        if (isWalletStopped(e)) throw e;
        // Part of it is still arriving: the move settles it first and goes, unquoted.
        if (!(e && e.kind === 'settle_first')) {
          if (/live coins of asset/.test(String(e && e.message))) throw new Error(DEFAULT_WORDS.stillArriving(io.meta(m.hex).ticker));
          throw new Error(DEFAULT_WORDS.notMoved);
        }
      }
      const can = await operatorFundable(m.hex, guard);
      if (can != null && m.atoms + big(q && q.change) > can) throw new Error(DEFAULT_WORDS.cannotMoveNow(words(m.hex, m.atoms)));
      quotes.push(q);
    }
    // The wallet's upkeep leaves these coins on the chain while they move and for a while after.
    await leaveOnChain();
    let within = null;
    for (const [k, m] of rest.entries()) {
      check(guard);
      try {
        const v = await io.leaf('offboard', { asset: m.hex, amount: String(m.atoms), address, ...(quotes[k] ? { shown: quotes[k] } : {}) }, guard);
        within = (v && v.round_within_seconds) || within;
      } catch (e) {
        if (isWalletStopped(e)) throw e;
        console.warn('[restricted] moving to the chain:', e && e.message);
        throw new Error(DEFAULT_WORDS.notMoved);
      }
    }
    return { done: false, what, minutes: minutesOf(i, within) };
  }

  // One look at a move under way: the library and the chain synced.
  async function moveCheck({ needs }, guard) {
    try { await io.leaf('sync', {}, guard); } catch (e) { if (isWalletStopped(e)) throw e; }
    check(guard);
    try { await io.sync(); } catch {}
    check(guard);
    const missing = await lacking(needs, guard);
    if (!missing.length) { await Promise.resolve(io.quietUntil(now() + KEEP_ON_CHAIN_MS)).catch(() => {}); return { done: true }; }
    return { done: false, waiting: (await underWay(guard)).some((o) => o.state === 'waiting') };
  }

  async function feeAsset({ pay, receive }, guard) {
    const onChain = await io.held(guard);
    const leaf = ((await io.leafSum()) || {}).perAsset || {};
    const held = (h) => big(onChain[h]) + big(leaf[h]);
    const ok = (h) => { try { return HEX64.test(h) && !restricted(h) && BigInt(io.feeRate(h)) > 0n; } catch { return false; } };
    if (!restricted(pay) && ok(pay)) return pay;
    if (ok(receive) && held(receive) > 0n) return receive;
    for (const h of new Set([...Object.keys(onChain), ...Object.keys(leaf)])) if (ok(h) && held(h) > 0n) return h;
    return null;
  }

  async function eligible({ asset, atoms }, guard) {
    const { aid } = identity();
    let j;
    try { j = await fetchJson(`${OPENAMP}/v1/eligibility?asset=${encodeURIComponent(asset)}&aid=${encodeURIComponent(aid)}&atoms=${encodeURIComponent(String(atoms || 1))}`, undefined, guard); } catch (e) { if (isWalletStopped(e)) throw e; return null; }
    if (!j || j.eligible !== false) return null;
    const m = io.meta(asset), c = contractOf(io.assets()[asset]);
    return approvalCard(j, { ticker: m.ticker, entity: c.entity || m.entity || null, domain: (c.entity && c.entity.domain) || m.domain }, aid);
  }

  const ops = {
    eligible,
    balance: ({ asset }) => { identity(); return String(io.balance(asset) || 0); },
    address: () => io.freshAddress(),
    feeAsset,
    fee: ({ asset }) => String(feeAtoms(asset, TRADE_VBYTES)),
    moveQuote,
    moveStart,
    moveCheck,
    moving: async (_, guard) => (await underWay(guard)).length > 0,
    send,
    drop: ({ id }) => { const p = pending.get(id); if (p) { pending.delete(id); p.drop(); } return true; },
    take,
  };

  // -> { ok: true, value } | { ok: false, error: { message, kind, coins } }; a wallet stopped throws.
  return async function ask(method, params, guard) {
    // A wallet stopped before its trade was sent: the trade held is dropped now, unsent.
    if (!guard() && method === 'send') ops.drop(params || {});
    check(guard);
    if (!Object.prototype.hasOwnProperty.call(ops, method)) throw new Error('no such request: ' + method);
    try {
      const value = await ops[method](params || {}, guard);
      check(guard);
      return { ok: true, value };
    } catch (e) {
      if (isWalletStopped(e)) throw e;
      return { ok: false, error: wireError(e) };
    }
  };
}
