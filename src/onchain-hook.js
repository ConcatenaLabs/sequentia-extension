// The default composer's `onchain` hook (vendor/user-trade.js) as the popup,
// background follower, and site-trade use it (sequentia-extension#96): mirrors
// the web wallet's user-onchain.js without ever bringing wallet keys or wollet
// out of the service worker. Chain status and outspend checks run directly
// against Esplora and live anchor finality; balance, fee, and covenant FILL
// signing/broadcasting go through `ask(method, params)` (src/onchain-wallet.js).

import { tradeChainStatus, tradeAnchorFinal, cancelledByOutspend } from '../vendor/trade-finality.js';
import { isWalletStopped } from './wallet-stopped.js';
import { ESPLORA, BASE } from './config.js';

const READ_TIMEOUT_MS = 20_000;
const HEX64 = /^[0-9a-f]{64}$/i;

const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };

// ctx: {
//   ask(method, params) -> { ok, value } | { ok: false, error } (service worker),
//   check?() -> throws walletStopped() when wallet/session is closed,
//   flush?() -> awaits durable persistence of trade records written in onTxid before broadcast,
//   depth?() -> operator's anchor depth (number | null),
//   fetchFn? -> bounded fetch function,
// }
export function makeOnchainDeps(ctx) {
  const fetchFn = ctx.fetchFn || ((...a) => fetch(...a));
  const check = ctx.check || (() => {});
  const timeout = () => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(READ_TIMEOUT_MS) : undefined);
  const get = async (url) => {
    check();
    const r = await fetchFn(url, { cache: 'no-store', signal: timeout() });
    check();
    return r;
  };

  async function ask(method, params = {}) {
    check();
    const r = await ctx.ask(method, params);
    check();
    if (r && r.ok) return r.value;
    const x = (r && r.error) || {};
    const e = new Error(x.message || 'the wallet refused');
    if (x.kind) e.kind = x.kind;
    if (x.code) e.code = x.code;
    if (x.status != null) e.status = x.status;
    throw e;
  }

  async function finality(txid) {
    const r = await get(`${BASE}/lsp/anchor?tx=${encodeURIComponent(txid)}`);
    if (!r.ok) throw new Error('trade finality: HTTP ' + r.status);
    return tradeAnchorFinal(await r.json(), ctx.depth ? ctx.depth() : null);
  }

  async function balance(asset) {
    return big(await ask('balance', { asset }));
  }

  async function fee(payAsset) {
    const r = await ask('fee', { asset: payAsset });
    return { asset: r.asset, atoms: big(r.atoms) };
  }

  // Two-step FILL: 'take' verifies, builds, signs and holds the tx unsent so
  // `onTxid` persists txid + ownInputs before 'send' broadcasts it.
  async function take(matched, { fee: shown, onTxid } = {}) {
    const made = await ask('take', {
      matched,
      ...(shown ? { fee: { asset: shown.asset, atoms: String(shown.atoms) } } : {}),
    });
    try {
      check();
      if (onTxid) onTxid(made.txid, made.ownInputs);
      if (ctx.flush) await ctx.flush();
      check();
    } catch (e) {
      if (!isWalletStopped(e)) e.kind = 'refused';
      Promise.resolve().then(() => ctx.ask('drop', { id: made.id })).catch(() => {});
      throw e;
    }
    return await ask('send', { id: made.id });
  }

  // Where a FILL stands: live finality check gates settlement; 'unknown' only on
  // HTTP 404. Any other HTTP/network/JSON error throws so an outage never reads as absent.
  async function status(txid) {
    if (!HEX64.test(String(txid || ''))) throw new Error('invalid txid');
    const res = await get(`${ESPLORA}/tx/${encodeURIComponent(txid)}`);
    if (res && res.status === 404) return 'unknown';
    if (!res || !res.ok) throw new Error(`explorer /tx/${txid}: HTTP ${res ? res.status : 'no response'}`);
    const tx = await res.json();
    check();
    if (!tx || typeof tx !== 'object') throw new Error(`explorer /tx/${txid}: malformed response`);
    return tradeChainStatus(tx.status, finality, txid);
  }

  function cancelled(txid, rec) {
    return cancelledByOutspend(async (path) => {
      const r = await get(ESPLORA + path);
      if (!r || !r.ok) throw new Error('outspend unavailable');
      return r.json();
    }, finality, txid, rec);
  }

  return { balance, fee, take, status, cancelled };
}
