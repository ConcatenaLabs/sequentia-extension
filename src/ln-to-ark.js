// LIGHTNING TO THE ARK, in the service worker: a wallet made before default mode held its coins in
// the Ark keeps balances in its own Lightning channels; in default mode they move by themselves,
// the BTC channel paying an invoice of the wallet's own Bitcoin ark (offscreen-ark.js), each asset
// channel a Lightning receive of its leaf wallet (offscreen-leaves.js), while the figure stays whole
// and says "Moving <amount> <TICKER> so it can be sent in seconds." The move itself, its limits and
// its words are the web wallet's (vendor/lightning-to-ark.js, copied unchanged); this module gives it
// the extension's channels, nodes, ark and leaf wallet. The service worker runs it on the
// `leafHost` alarm; what is on its way is kept in storage, so a worker that slept carries it on.

import { mountLightningToArk, allowanceAtoms, CLOSE_UNILATERAL_S } from '../vendor/lightning-to-ark.js';
import { seqlnPaymentLimits } from '../vendor/seqln.js';
import * as ln from './ln.js';
import * as leaves from './leaves.js';
import * as dm from './default-mode.js';
import * as A from './assets.js';
import * as engine from './engine.js';
import { mode, walletTag } from './mode.js';
import { sessionMnemonic } from './vault.js';
import { keptRead, figureReads } from './kept-read.js';

// The tag the move keys its record by, read before each pass (the shim's storage is synchronous).
let tagNow = 'default';
// When a person last asked the wallet for something (a popup or a site): the move waits twenty
// seconds after it.
let personAt = 0;
export function notePerson() { personAt = Date.now(); }

// A channel's rate as the signer values it (reference atoms per 10^8 of its atoms), or null.
function signerRate(kind) {
  if (kind === 'btc' || kind === 'BTC') {
    const p = Number(A.priceFor('BTC'));
    return p > 0 ? BigInt(Math.round(p * 1e8)) : null;
  }
  const e = A.feeRateEntry(kind);
  return e && e.rate > 0 ? BigInt(e.rate) : null;
}
// What closing a channel of `kind` costs this side, as an estimate: a cooperative close of about
// 200 vB at 2 reference atoms a vByte, in the channel's own atoms (the web wallet's estimate).
function closeFee(kind) {
  if (kind === 'BTC') return 400n;
  const e = A.feeRateEntry(kind), r = e && e.rate;
  if (!(r > 0)) return null;
  return (400n * 100_000_000n + BigInt(r) - 1n) / BigInt(r);
}
// The move's reads of the leaf wallet are awaited and acted on (what is still moving, which emptied
// channel to close): they are kept in the host's line, never refused as busy (`keep`), and a refusal
// for any other reason reaches the move, which leaves its state as it was until its next pass. Its
// figures read the coins at once (`drawing`, in channelPart and moving below): the last reading,
// never a command per figure (src/kept-read.js).
const keep = { keep: true };
const leafCoins = figureReads(keptRead(() => leaves.runAny('coins', {}, keep)));
const move = mountLightningToArk({
  dev: async () => (await mode()) === 'developer',
  personBusy: () => Date.now() - personAt < 20_000,
  channels: () => ln.ownChannels(),
  kindOf: (c) => ln.channelKind(c),
  refreshChannels: async () => { await ln.refreshStatus(); },
  connect: (kind) => ln.readyNode(kind),
  pay: (p) => ln.nodePay(p),
  payStatus: (p) => ln.nodePayStatus(p),
  ark: {
    isOpen: () => dm.arkIsOpen(),
    invoice: (sats, description) => dm.arkInvoice(sats, description),
    received: (hash) => dm.invoiceReceived(hash),
    refresh: async () => {},
    // The Bitcoin ark server's limits (its largest coin), as the wallet last read them: a move
    // over the largest is cut to it, and nothing moves before they are read.
    info: () => dm.arkInfo(),
    claimable: () => dm.arkClaimable(),
  },
  leaves: {
    isOpen: async () => { try { return !!(await leaves.status()).open; } catch { return false; } },
    info: () => leaves.runAny('info', {}, keep),
    coins: leafCoins.read,
    run: (command, args) => leaves.runAny(command, args, keep),
  },
  // The device's daily Lightning limit is the signer's default: 1,000 reference units a day,
  // held in each asset at the node's fee rate (vendor/seqln.js).
  allowance: async (kind) => allowanceAtoms(seqlnPaymentLimits(), kind, signerRate(kind)),
  closeFee: async (kind) => closeFee(kind),
  close: ({ kind, channel }) => ln.closeToWallet({ kind, scid: channel.short_channel_id, node_key: channel.node_key, unilateraltimeout: CLOSE_UNILATERAL_S }),
  // What a close of an emptied asset channel pays stays in the figure until the wallet holds the
  // close's transaction; a BTC close is not held (its scan is not this worker's to ask).
  seen: async (kind, txid) => kind === 'BTC' || engine.hasSeqTx(txid),
  seenNow: (kind, txid) => (kind === 'BTC' ? true : engine.hasSeqTx(txid)),
  store: localStorage, tag: () => tagNow,
  log: (...a) => console.log(...a),
});

// One pass of both moves, while the wallet is unlocked and in default mode.
export async function tick() {
  if (!(await sessionMnemonic())) return;
  if ((await mode()) !== 'user') return;
  tagNow = (await walletTag()) || 'default';
  try { await ln.refreshStatus(); } catch {}
  await Promise.allSettled([move.tick(), move.tickAssets()]);
}

// For the overview: the channels' part of `kind`'s figure, `read` as last read; what is moving.
export function channelPart(kind, read) { return leafCoins.drawing(() => move.channelPart(kind, read)); }
export function moving(kind) { return leafCoins.drawing(() => move.moving(kind)); }
export function ownHashes() { return move.ownHashes(); }
export function setTag(t) { if (t) tagNow = t; }
