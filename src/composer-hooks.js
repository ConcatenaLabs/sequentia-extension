// The default composer's chain-money, restore and move-in hooks (sequentia-extension#207): the web
// wallet's own (vendor/trade-chain.js), over what the service worker reads of the wallet. No DOM and
// no page globals. One is made for each composer, so for one wallet in one unlocked session: every
// request goes through `trpc`, which names that wallet (tag, generation) and refuses once the
// composer is let go of (src/trade-lifecycle.js).
import { makeChainHooks, createMoveLedger } from '../vendor/trade-chain.js';
import { DEFAULT_WORDS, anchorDepth, arrivingAtoms, settleMinutesOf } from '../vendor/default-arca.js';
import { leafPerAsset } from './balance-view.js';
import { isWalletStopped, WALLET_STOPPED } from './wallet-stopped.js';

export const OPEN_EVERY_MS = 1000;
export const OPEN_MOST_MS = 60_000;          // a wallet that has not opened by then: said so
export const FINDING_SLOW_MS = 3 * 60_000;
export const FINDING_MOST_MS = 10 * 60_000;
const ASK_AGAIN_MS = 2000;                   // after a move-in poll that did not answer

const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };

export function makeComposerHooks({
  trpc, life, tag, store, assets = () => [], devMode = () => false, isOampAsset = () => false,
  held = () => 0n, changed = () => {}, log = () => {},
  now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), newId = () => crypto.randomUUID(),
}) {
  // What the service worker last said of the wallet ('default.chainFacts'), or null before.
  let facts = null;
  let drawn = '';
  const of = (map, hex) => (map && map[hex] !== undefined && map[hex] !== null ? map[hex] : null);
  const info = () => (facts && facts.info) || null;
  const balance = () => (facts && facts.balance) || null;

  // Reads the facts again; `extra`: an asset to read besides those listed.
  async function refresh(extra = null) {
    const list = [...new Set([...assets(), extra].filter((a) => typeof a === 'string' && /^[0-9a-f]{64}$/.test(a)))];
    const next = await trpc('default.chainFacts', { assets: list });
    life.check();
    // An asset not read this time keeps its last figures.
    facts = { ...next, onchain: { ...facts?.onchain, ...next.onchain }, less: { ...facts?.less, ...next.less }, margin: { ...facts?.margin, ...next.margin } };
    const shown = JSON.stringify([!!facts.open, list.map((a) => String(onItsWay(a)))]);
    if (shown !== drawn) { drawn = shown; changed(); }
    return facts;
  }

  // What of an asset is in the tree and not spendable yet (a board not final, a payment a round
  // has not completed): a trade settles it first.
  const onItsWay = (hex) => (hex === 'BTC' || !balance() ? 0n : arrivingAtoms(balance(), hex));

  const ledger = createMoveLedger({ store, tag: () => tag, now });

  // One move in, asked of the leaf host and polled: each ask answers within seconds, and the host
  // ends a move nobody asks after (the popup closed). A lock or another wallet ends it at once.
  async function bringIn(asset, { want = 0n, until = now() + 10 * 60_000, since = now(), stop = null } = {}) {
    const id = newId();
    const stopped = () => { try { return !!(stop && stop()); } catch { return false; } };
    for (;;) {
      if (!life.alive || devMode()) return null;
      if (stopped()) { await trpc('default.bringStop', { id }).catch(() => {}); return null; }
      try {
        const r = await trpc('default.bringIn', { id, asset, want: String(want), until, since });
        if (r && r.done) { if (r.value && r.value.boarded) await refresh(asset).catch(() => {}); return r.value; }
      } catch (e) {
        if (isWalletStopped(e) || !life.alive) return null;
        log('[trade] moving in:', e && e.message);
        if (now() >= until) return null;
        await sleep(ASK_AGAIN_MS);
      }
    }
  }

  // What the web wallet's hooks ask of its leaf wallet, answered from the facts.
  const leaves = {
    isOpen: () => !!(facts && facts.open),
    stillRestoring: () => !!(facts && facts.restoring),
    onchainLessBoards: (hex, n) => { const v = of(facts && facts.less, hex); return v === null || big(v) > n ? n : big(v); },
    frozenOnchain: (hex) => big(of(balance() && balance().sequentia_onchain_frozen, hex)),
    boardable: (hex, atoms) => {
      const a = (info()?.server_info?.assets || []).find((x) => x && x.asset === hex);
      return !!a && big(atoms) >= big(a.min_leaf);
    },
    leafAtoms: (hex) => big(balance() ? leafPerAsset(balance())[hex] : 0),
    arriving: onItsWay,
    anchorDepth: () => anchorDepth(info()),
    settleMinutes: () => settleMinutesOf(info()),
    bringIn,
    movedFees: ledger.movedFees,
    releaseFor: (asset, ids) => trpc('default.leafRelease', { asset, leaves: ids }),
  };

  const chain = makeChainHooks({
    leaves,
    availableFor: (hex) => big(of(facts && facts.onchain, hex)),
    devMode, isOampAsset, onItsWay,
    // The extension knows of no limit on what the tree holds of an asset.
    arkRoom: () => null,
    feeMarginAtoms: (hex) => big(of(facts && facts.margin, hex)),
  });
  const engine = chain.engineHooks();

  // The composer's one wait before a price: null once the leaf wallet is open and has read what it
  // holds, else why the trade is not priced, in default mode's words. Never throws.
  async function opening(say) {
    const t0 = now();
    for (;;) {
      if (!life.alive) return WALLET_STOPPED;
      if (devMode()) return null;
      let f = null;
      try { f = await refresh(); } catch (e) {
        if (isWalletStopped(e) || !life.alive) return WALLET_STOPPED;
        log('[trade] opening:', e && e.message);
      }
      if (f && f.open && !f.restoring) return null;
      const waited = now() - t0, finding = !!(f && f.restoring);
      if (finding && f.unreachable) return DEFAULT_WORDS.findingStalledPay;
      if (finding && waited >= FINDING_MOST_MS) return DEFAULT_WORDS.findingLongPay;
      if (!finding && waited >= OPEN_MOST_MS) return DEFAULT_WORDS.stillOpening;
      say(!finding ? DEFAULT_WORDS.waitOpening : waited >= FINDING_SLOW_MS ? DEFAULT_WORDS.findingSlow : DEFAULT_WORDS.finding);
      await sleep(OPEN_EVERY_MS);
    }
  }

  const { anchorDepth: depth, ...hooks } = engine;
  return {
    refresh,
    anchorDepth: depth,
    // For user-trade.js createEngine.
    engine: {
      ...hooks,
      chain: async (a) => {
        if (devMode() || isOampAsset(a)) return null;
        await refresh(a);
        return engine.chain(a);
      },
    },
    // For user-composer.js mountUserComposer. The composer adds what is on its way to what is held
    // (its Max, its lists), so what it is told is held leaves that out.
    composer: {
      ...chain.composerHooks(),
      opening,
      held: (a) => { const n = big(held(a)) - onItsWay(a); return n > 0n ? n : 0n; },
    },
  };
}
