// The default composer's `restricted` hook (vendor/user-trade.js, vendor/restricted-engine.js) as
// the popup and the background follower give it (sequentia-extension#207): the web wallet's
// restrictedDeps. The relay, the policy server's public answers and the chain are read here;
// everything of the wallet's (its account, coins, keys, rates and moves) is asked of the service
// worker through `ask(method, params)` (src/restricted-wallet.js), for one wallet only. No key and
// no signature is ever here. No DOM and no page globals.

import { makeRestrictedHost } from '../vendor/restricted-host.js';
import { restrictedEntries } from '../vendor/restricted-trade.js';
import { tradeAnchorFinal } from '../vendor/trade-finality.js';
import { DEFAULT_WORDS } from '../vendor/default-arca.js';
import { admittedSources } from '../vendor/tooling/lsp/single-step-book.mjs';
import { isWalletStopped } from './wallet-stopped.js';
import { OPENAMP, ESPLORA, BASE } from './config.js';

export const AVAILABLE_FOR_MS = 10 * 60_000;
export const MOVE_POLL_MS = 10_000;
export const MOVE_WAIT_MS = 45 * 60_000;
const SLOW_POLLS = 18;                     // still waiting for a round after this many: said so
const READ_TIMEOUT_MS = 20_000;
const HEX64 = /^[0-9a-f]{64}$/;

const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };

// ctx: ask(method, params); check() (throws once the wallet is let go of); assets() -> the policy
// server's assets { id: { enforcement, ticker } }; name(hex); relayBook(base, quote) -> the pair's
// offers, verified, with their `_relayJson`; relayBase(); pairs(), genesis() (for btcBuys);
// held(hex), onItsWay(hex) of an asset that is not restricted; depth() (the operator's anchor
// depth); fetchFn; now; sleep
export function makeRestrictedDeps(ctx) {
  const now = ctx.now || (() => Date.now());
  const sleep = ctx.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const fetchFn = ctx.fetchFn || ((...a) => fetch(...a));
  const check = ctx.check || (() => {});
  const get = (url) => fetchFn(url, { cache: 'no-store', signal: AbortSignal.timeout(READ_TIMEOUT_MS) });

  async function ask(method, params = {}) {
    check();
    const r = await ctx.ask(method, params);
    check();
    if (r && r.ok) return r.value;
    const x = (r && r.error) || {};
    const e = new Error(x.message || 'the wallet refused');
    if (x.kind) e.kind = x.kind;
    if (x.coins) e.coins = x.coins;
    throw e;
  }

  const isRestricted = (hex) => {
    const a = ctx.assets()[hex];
    return !!a && (!a.enforcement || a.enforcement === 'cosign');
  };

  // Whether the policy server answers eligibility: without its parameters it answers 400 where the
  // endpoint exists, 404 where it does not.
  let on = { at: -Infinity, value: false };
  async function available() {
    if (now() - on.at < AVAILABLE_FOR_MS) return on.value;
    let value = false;
    try { const r = await get(OPENAMP + '/v1/eligibility'); value = r.status !== 404 && r.status < 500; } catch {}
    on = { at: now(), value };
    return value;
  }

  // The chain's side of a trade sent, which reads nothing of the wallet's.
  const chain = makeRestrictedHost({
    esplora: async (path) => {
      const r = await get(ESPLORA + path);
      if (r.status === 404) return null;
      if (!r.ok) { const e = new Error('explorer: HTTP ' + r.status); e.status = r.status; throw e; }
      return r.json();
    },
    finality: async (txid) => {
      const r = await get(BASE + '/lsp/anchor?tx=' + encodeURIComponent(txid));
      if (!r.ok) throw new Error('trade finality: HTTP ' + r.status);
      return tradeAnchorFinal(await r.json(), ctx.depth ? ctx.depth() : null);
    },
  });

  // What the trade pays from, moved to the chain first, waited for while the wallet is open.
  async function ensure(needs, say) {
    const list = needs.map((n) => ({ hex: n.hex, atoms: String(n.atoms) }));
    const start = await ask('moveStart', { needs: list });
    if (start.done) return false;
    say(DEFAULT_WORDS.movingOut(start.what, 'traded', start.minutes));
    const until = now() + MOVE_WAIT_MS;
    for (let n = 1; now() < until; n++) {
      await sleep(MOVE_POLL_MS);
      const r = await ask('moveCheck', { needs: list });
      if (r.done) return true;
      if (r.waiting && n >= SLOW_POLLS && n % 3 === 0) say(DEFAULT_WORDS.movingWaits(start.what, 'traded'));
    }
    throw new Error(DEFAULT_WORDS.notReady);
  }

  // The trade, taken: built, checked and signed by the service worker, which holds it until its
  // txid is in the record (`onTxid`), then broadcasts it.
  async function take(entry, { receive, feeAsset, only, onTxid } = {}) {
    const raw = entry.raw || {};
    const made = await ask('take', { kind: entry.kind, raw: raw._relayJson || raw, status: raw._status || null,
      receive: String(receive ?? 0), feeAsset, ...(only ? { only } : {}) });
    try {
      check();
      if (onTxid) onTxid(made.txid, made.ownInputs);
      check();
    } catch (e) {
      // Nothing was broadcast. A wallet stopped stays one: its record is never ended for it.
      if (!isWalletStopped(e)) e.kind = 'refused';
      Promise.resolve().then(() => ctx.ask('drop', { id: made.id })).catch(() => {});
      throw e;
    }
    return await ask('send', { id: made.id });
  }

  return {
    available,
    isRestricted,
    book: (pay, receive) => (isRestricted(receive) ? ctx.relayBook(receive, pay) : ctx.relayBook(pay, receive)),
    // The assets the book trades a restricted asset for now, in the trade's direction.
    sellers: async (hex, { sell = false } = {}) => {
      try {
        const r = await get(`${ctx.relayBase()}/v1/markets`);
        const j = r.ok ? await r.json() : {};
        const out = [];
        for (const p of (j.markets || []).map((m) => m.pair || m).filter((p) => p && p.base_asset === hex && HEX64.test(p.quote_asset || ''))) {
          const book = await ctx.relayBook(hex, p.quote_asset);
          const dir = sell ? { payAsset: hex, receiveAsset: p.quote_asset } : { payAsset: p.quote_asset, receiveAsset: hex };
          if (restrictedEntries(book, dir).length) out.push({ asset: p.quote_asset });
        }
        return out;
      } catch { return []; }
    },
    btcBuys: (hex, { sell = false } = {}) => {
      const pairs = ctx.pairs && ctx.pairs(), g = ctx.genesis && ctx.genesis();
      return !!(pairs && g && (sell ? admittedSources(pairs, g, hex, 'BTC') : admittedSources(pairs, g, 'BTC', hex)).length);
    },
    eligible: (asset, atoms) => ask('eligible', { asset, atoms: String(atoms || 1) }),
    held: async (hex) => (isRestricted(hex) ? big(await ask('balance', { asset: hex })) : big(await ctx.held(hex))),
    onItsWay: (hex) => (isRestricted(hex) || !ctx.onItsWay ? 0n : ctx.onItsWay(hex)),
    moveQuote: async (needs) => {
      const q = await ask('moveQuote', { needs: needs.map((n) => ({ hex: n.hex, atoms: String(n.atoms) })) });
      return q && { minutes: q.minutes, fees: q.fees.map((f) => ({ asset: f.asset, atoms: big(f.atoms) })) };
    },
    feeAsset: (pay, receive) => ask('feeAsset', { pay, receive }),
    fee: async (asset) => big(await ask('fee', { asset })),
    ensure,
    moving: () => ask('moving'),
    address: () => ask('address'),
    unspent: async (op) => {
      try { await chain.coinsAt([op]); return true; } catch (e) { return !/ is spent$/.test(String(e?.message ?? e)); }
    },
    take,
    status: (txid) => chain.status(txid),
    cancelled: (txid, rec) => chain.cancelled(txid, rec),
    name: (hex) => ctx.name(hex),
  };
}
