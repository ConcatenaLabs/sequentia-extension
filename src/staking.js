// SEQUENTIA staking pools, from the extension.
//
// What this offers is DELEGATION: lend the stake weight this wallet's staking
// key already carries to a pool, move it between pools, and take it back; and
// the stakes of that key, however they were bonded (the web wallet bonds with a
// height lock, Ambra with a time lock): listed, counted in the balance, unbonded
// once their lock has passed and withdrawn into the wallet once unbonded. It does
// not bond new stakes, and it does not offer running a pool.
//
// The line is not arbitrary. Announcing a payout policy binds every block a key
// ever produces and needs that key online on the machine producing them, which
// does not belong to a browser popup that is closed most of the time. Delegating
// asks nothing of the device afterwards: the record sits on-chain lending weight
// whether or not this extension is ever opened again.
//
// The safety properties that make that reasonable, all enforced by the chain:
//   * the pool's key appears nowhere in the staking output's spending
//     condition, so a pool can never spend a delegator's coins;
//   * delegating moves no staked coins at all, and neither does leaving: the
//     record is a separate small output (RECORD_ATOMS) that comes back, less
//     the fees of the transactions that spent it, on leaving;
//   * only this wallet's staking key can spend the delegation record, so
//     leaving needs nobody's cooperation and has no notice period.
//
// The network accepts a delegation record only from a transaction that spends
// a coin of its controller, the wallet's staking key (m/2/0), and every spend
// of a record carries the signature the chain wants at the block it enters.
// Joining is therefore two transactions, mined together: an ordinary wallet
// payment to the staking key's P2WPKH (the authorization), then the record,
// funded by that coin alone.
//
// Because of that last one, "leave" must always work. This module therefore
// never gates leaving on the pool board being reachable, and reports its own
// unavailability rather than silently disabling the button.

import * as lwk from '../pkg/lwk_wasm.js';
import { btc } from '../vendor/btc.js';
import { BASE, ESPLORA, RECORDS_V2_HEIGHT, UNBOND_ANCHOR_DEPTH, ANCHOR_URL } from './config.js';
import {
  getSigner, getWollet, getMnemonic, getNetwork, withWollet, signPset, broadcastRaw, broadcastOwnHex, syncFresh,
} from './engine.js';
import { stGet, stSet } from './util.js';
import * as stakeRecords from '../vendor/stake-records.js';
import * as idleStake from '../vendor/idle-stake.js';
import { heldAtoms, lockWords } from './stake-view.js';
// Kept in its own module, free of the wasm engine, so the copy that IS the
// delegator's protection can be unit-tested.
export { delegationWarnings as warnings } from './staking-warnings.js';

export const POOLS_URL = BASE + '/pools/pools.json';

/// The wallet's rate for staking transactions, in atoms of the Sequence token
/// per 1000 vbytes. Each fee is the built transaction's own size at this rate
/// (`stakeRecords.feeAtMeasuredSize`): built at the estimate in
/// `stakeRecords.VBYTES`, measured, and built again when the estimate was short.
export const FEE_RATE_SAT_KVB = 2000n;

/// A record spend signed for the next block is refused from the block where
/// the network changes how records are signed, and a node evicts it from its
/// mempool there. Unless the spend has the next block and this many after it to
/// confirm in before the change, it is not built at all.
const SIGNING_MARGIN = 3;

/// Whether the vendored wasm build can create a record the way the network
/// requires and SPEND one. Shipping "join a pool" without "leave a pool" would
/// be a one-way door, so the whole feature reports itself unavailable rather
/// than offering half of it.
export function supported() {
  return typeof lwk.findDelegationRecords === 'function'
      && typeof lwk.buildDelegationSpendTx === 'function'
      && typeof lwk.buildDelegationCreateTx === 'function'
      && typeof lwk.stakeRecordSigning === 'function'
      && typeof lwk.TxBuilder === 'function'
      && typeof lwk.TxBuilder.prototype.addRecordAuthorization === 'function';
}

const hexOf = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

/// The scriptPubKey of the staking key's P2WPKH: where the authorization pays,
/// and the coin a record is created from.
export function stakerScript(controller) {
  const bytes = Uint8Array.from(controller.match(/../g).map((b) => parseInt(b, 16)));
  return hexOf(btc.p2wpkh(bytes).script);
}

/// The public pool board's feed. Read-only and advisory: everything here is
/// about CHOOSING a pool, never about leaving one.
export async function fetchPools() {
  const r = await fetch(POOLS_URL, { cache: 'no-store' });
  if (!r.ok) throw new Error('pool board returned ' + r.status);
  const j = await r.json();
  if (!j || !Array.isArray(j.pools)) throw new Error('unexpected pool board response');
  return j;
}

/// Signers worth probing for a record of ours, beyond whatever the wallet's own
/// history turns up: every pool on the board, plus any signer this device has
/// delegated to before.
///
/// The remembered set is a HINT, never a source of truth. It exists because a
/// pool that commands no weight and has announced no policy does not appear on
/// the board at all, and a wallet that pasted such a key would otherwise have no
/// way to name it again.
const HINT_KEY = 'seq.staking.signerHints';

async function loadHints() {
  try { return (await chrome.storage.local.get(HINT_KEY))[HINT_KEY] || []; }
  catch { return []; }
}

async function rememberSigner(signer) {
  try {
    const seen = await loadHints();
    if (seen.includes(signer)) return;
    // Bounded: this is a lookup hint, not a history.
    await chrome.storage.local.set({ [HINT_KEY]: [signer, ...seen].slice(0, 20) });
  } catch { /* a hint that cannot be stored simply is not used */ }
}

/// Two groups, tried in order: the signers this device has used, then the rest
/// of the board.
///
/// The first group is one or two keys and hits immediately in the ordinary case,
/// where the whole sweep would cost one request per pool on every refresh. The
/// second exists for the case the first cannot cover: a seed restored onto a
/// device that remembers nothing.
async function probeGroups(board) {
  const hints = await loadHints();
  const seen = new Set(hints);
  const rest = [];
  for (const p of (board && board.pools) || []) {
    if (!seen.has(p.signer)) { seen.add(p.signer); rest.push(p.signer); }
  }
  return [hints, rest];
}

/// The Electrum-style scripthash this explorer indexes by.
///
/// It is the FORWARD sha256 of the scriptPubKey, verified against the deployed
/// esplora rather than assumed: the reversed form is the more common convention
/// and returns an empty list here, which would look exactly like "you are not
/// delegating" -- the worst possible wrong answer for a feature whose whole
/// promise is that you can always leave.
async function scriptHash(scriptHex) {
  const bytes = Uint8Array.from(scriptHex.match(/../g).map((b) => parseInt(b, 16)));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/// Records naming `controller` in transactions that spend a coin of the
/// staking key's P2WPKH, from that script's history on the explorer, newest
/// first. The explorer pages confirmed history 25 at a time; the walk is
/// bounded, and the newest pages are the ones that matter.
const HISTORY_PAGES = 40;
async function recordsFromStakerScript(controller) {
  const found = [];
  let spk;
  try { spk = stakerScript(controller); } catch { return found; }
  let url = `${ESPLORA}/scripthash/${await scriptHash(spk)}/txs`;
  const h = url.slice(0, -'/txs'.length);
  for (let page = 0; page < HISTORY_PAGES && url; page++) {
    let txs;
    try {
      const r = await fetch(url);
      if (!r.ok) break;
      txs = await r.json();
    } catch { break; }
    if (!Array.isArray(txs) || !txs.length) break;
    for (const t of txs) {
      const spends = (t.vin || []).some((i) => i && i.prevout && i.prevout.scriptpubkey === spk);
      if (!spends) continue;
      (t.vout || []).forEach((o, vout) => {
        let parsed = null;
        try { parsed = lwk.parseDelegationScript(o.scriptpubkey || ''); } catch {}
        if (!parsed || parsed.controller !== controller || o.value == null) return;
        found.push({ txid: t.txid, vout, signer: parsed.signer, atoms: BigInt(o.value),
                     height: t.status && t.status.confirmed ? t.status.block_height : null,
                     fromHistory: true });
      });
    }
    const confirmed = txs.filter((t) => t.status && t.status.confirmed);
    url = confirmed.length >= 25 ? `${h}/txs/chain/${confirmed[confirmed.length - 1].txid}` : null;
  }
  return found;
}

/// This wallet's live delegation record, or null.
///
/// Three ways of looking, because no one of them is enough:
///
///  * the history of the staking key's P2WPKH finds the record a JOIN created:
///    that transaction spends the authorization coin at that script and
///    nothing of the wallet's, so the wallet's own scan never downloads it;
///  * the wallet's own history finds a record funded straight from its coins,
///    which is how records were created before the network required the
///    controller's coin;
///  * asking the explorer for unspent outputs at the record script for each
///    candidate signer finds one created by a MOVE (which spends only the old
///    bare record and pays only the new one), and survives a restore onto a
///    device that has never seen any of this.
///
/// The record is a bare script, so the wallet cannot answer any of these by
/// itself.
export async function findDelegation(board) {
  if (!supported()) return null;
  const controller = getSigner().stakerPublicKey();
  const byOutpoint = new Map();
  const key = (c) => `${c.txid}:${c.vout}`;

  // 1) What a join created: a transaction spending a coin of the staking
  //    key's P2WPKH. Only those are read; the same script also receives
  //    payouts, and they create no record.
  for (const c of await recordsFromStakerScript(controller)) byOutpoint.set(key(c), c);

  // 2) What this wallet funded itself.
  try {
    for (const wtx of getWollet().transactions()) {
      let hex;
      try { hex = wtx.tx().toString(); } catch { continue; }
      let found;
      try { found = lwk.findDelegationRecords(hex, controller); } catch { continue; }
      for (const f of found || []) {
        const c = { txid: wtx.txid().toString(), vout: f.vout, signer: f.signer,
                    atoms: BigInt(f.value), height: wtx.height(), fromHistory: true };
        byOutpoint.set(key(c), c);
      }
    }
  } catch { /* an unreadable history must not stop the explorer probe */ }

  // 3) What is out there under our controller, whoever created it. These come
  //    back already filtered to UNSPENT, which is the question that matters.
  //    The second group is only swept when the first found nothing, so the
  //    ordinary case costs one request rather than one per pool.
  let probed = 0;
  for (const group of await probeGroups(board)) {
    // Skip the wider sweep only when an EARLIER PROBE found something. Keying
    // this off byOutpoint would skip it whenever the history pass found the
    // record this wallet funded -- exactly the record a later move has spent.
    if (probed) break;
    for (const signer of group) {
      let spk;
      try { spk = lwk.sequentiaDelegationScript(controller, signer); } catch { continue; }
      try {
        const h = await scriptHash(spk);
        const r = await fetch(`${ESPLORA}/scripthash/${h}/utxo`);
        if (!r.ok) continue;
        for (const u of await r.json()) {
          const c = { txid: u.txid, vout: u.vout, signer, atoms: BigInt(u.value),
                      height: u.status && u.status.confirmed ? u.status.block_height : null,
                      unspent: true };
          byOutpoint.set(key(c), c);
          probed++;
        }
      } catch { /* transient: the other signers still get their turn */ }
    }
  }

  const candidates = [...byOutpoint.values()];
  if (!candidates.length) return null;
  // Unconfirmed first (it is the most recent thing that happened), then by
  // height descending: a move spends the old record and creates a new one, so
  // the most recent unspent record is the one in force.
  candidates.sort((a, b) => {
    const au = a.height == null, bu = b.height == null;
    if (au !== bu) return au ? -1 : 1;
    if (au) return 0;
    return b.height - a.height;
  });
  for (const c of candidates) {
    try {
      if (!c.unspent) {
        const r = await fetch(`${ESPLORA}/tx/${c.txid}/outspend/${c.vout}`);
        if (!r.ok) continue;
        if ((await r.json())?.spent) continue;   // superseded, or already reclaimed
      }
      if (c.height == null) {
        const st = await fetch(`${ESPLORA}/tx/${c.txid}/status`);
        c.confirmed = st.ok ? !!(await st.json()).confirmed : false;
      } else {
        c.confirmed = true;
      }
      return c;
    } catch { /* transient: try the next candidate */ }
  }
  return null;
}

/// The chain tip. A record spend is signed for the block after it, and every
/// transaction here uses it as nLockTime (anti fee-sniping). 0 means unknown:
/// a record spend refuses to be built on it.
async function tipHeight() {
  try {
    const r = await fetch(`${ESPLORA}/blocks/tip/height`);
    if (r.ok) {
      const h = parseInt((await r.text()).trim(), 10);
      if (Number.isFinite(h) && h >= 0) return h;
    }
  } catch {}
  return 0;
}

function requireSupport() {
  if (!supported()) {
    throw new Error('this build cannot spend a delegation record, so it will not create one either; update the extension');
  }
}

function checkSigner(signerPubkey) {
  const target = String(signerPubkey || '').trim().toLowerCase();
  if (!/^0[23][0-9a-f]{64}$/.test(target)) throw new Error('a pool signer key is 66 hex characters');
  return target;
}

/// The join this wallet has in flight (`stakeRecords.PENDING_JOIN_KEY`, kept per
/// staking key here), or null.
function pendingJoin(ctx) {
  try { const s = ctx.store.getItem(stakeRecords.PENDING_JOIN_KEY); return s ? JSON.parse(s) : null; } catch { return null; }
}

/// The wallet's payment to its own staking key for a join, signed and
/// finalized but not broadcast: `commitJoin` stores the join before it sends
/// anything, so an interrupted join can be finished from what was kept.
async function signAuthorization(controller, atoms) {
  const pset = await withWollet(async () => getNetwork().txBuilder()
    .addRecordAuthorization(controller, atoms)
    .feeRate(Number(FEE_RATE_SAT_KVB))
    .finish(getWollet())
    .toString());
  const signed = await signPset(pset);
  return withWollet(async () => {
    const tx = getWollet().finalize(new lwk.Pset(signed)).extractTx();
    let fee = null;
    try { fee = BigInt(tx.fee(getNetwork().policyAsset())); } catch {}
    return { hex: tx.toString(), txid: tx.txid().toString(), fee };
  });
}

/// What an earlier join of this wallet left at its staking key and no record
/// spent, in atoms (`stakeRecords.findKeyCoins`: only coins of transactions this
/// wallet sent, never a pool's payouts or anyone else's payment there).
export async function waitingAtoms(ctx = stakeCtx()) {
  let n = 0n;
  for (const c of await stakeRecords.findKeyCoins(ctx)) n += c.atoms;
  return n;
}

/// Finish or retire the join in flight (`stakeRecords.resumeJoin`): sent again
/// while its statement is fresh, built again from the coin it paid once that
/// statement has expired or is about to. Answers what it did ('none' when
/// there is nothing to do, or when the explorer cannot be read now).
export async function resumeJoin(ctx = stakeCtx()) {
  if (!supported()) return 'none';
  try { return await stakeRecords.resumeJoin(ctx); }
  catch (e) { console.warn('[staking] the join in flight could not be finished now:', (e && e.message) ?? e); return 'none'; }
}

// Reviews of a join, a move and a leave: each built here, shown in the popup,
// and sent only once the popup confirms it. A review not confirmed sends nothing.
const recordReviews = new Map();
let nextRecordReview = 1;
const reviewId = (kind) => kind[0] + 'r' + nextRecordReview++;

/// The review of a join: the delegation read again now (a record made meanwhile
/// from another page or device would make this one refused), a coin an earlier
/// join of this wallet left at the staking key used if it can pay for the join
/// and leave the record its next step (`joinableKeyCoin`), and both
/// transactions built and signed, nothing sent. Answers `{ id, signer, keyCoin,
/// recordAtoms, createFee, authFee, coinAtoms }`, amounts as strings.
export async function prepareJoinReview(signerPubkey) {
  requireSupport();
  const ctx = stakeCtx();
  const target = checkSigner(signerPubkey);
  if (target === ctx.stakerPublicKey()) {
    throw new Error('that is this wallet\'s own staking key; delegating to yourself is what already happens with no pool at all');
  }
  // A join kept in flight is replaced by this one when both spend the same coin,
  // and refused (JOIN_PENDING) otherwise: commitJoinOnce decides, when it is sent.
  const groups = await probeGroups(await fetchPools().catch(() => null));
  if (await stakeRecords.findDelegation({ ...ctx, hints: () => groups }, { strict: true })) {
    const e = new Error(stakeRecords.ALREADY_IN_POOL); e.code = 'already-in-pool'; throw e;
  }
  await rememberSigner(target);
  // The payment is built from the wallet's coins as a scan begun now finds them,
  // as every spend of this wallet is: a worker just restarted holds none yet.
  await syncFresh();
  const keyCoin = await stakeRecords.joinableKeyCoin(ctx);
  const p = await stakeRecords.prepareJoin(ctx, target, { keyCoin });
  const id = reviewId('join');
  recordReviews.set(id, { kind: 'join', p, hints: groups });
  return { id, signer: p.signer, keyCoin: !!p.keyCoin, recordAtoms: String(p.recordAtoms), createFee: String(p.createFee),
           authFee: p.authFee != null ? String(p.authFee) : null, coinAtoms: String(p.coinAtoms),
           vsize: p.createVsize, expiry: p.expiry };
}

/// The review of a move (`rotateTo`) or a leave (null): built against the tip,
/// its fee from its measured size, nothing sent. A move the record cannot afford
/// is refused before anything is signed (`stakeRecords.MOVE_UNAFFORDABLE`).
/// Answers `{ id, kind, signer, feeAtoms, keeps | back, from }`.
export async function prepareSpendReview(rotateTo) {
  let board = null;
  try { board = await fetchPools(); } catch {}
  const record = await findDelegation(board);
  const built = await buildSpend(record, rotateTo || null);
  const kind = built.repointed ? 'move' : 'leave';
  const id = reviewId(kind);
  recordReviews.set(id, { kind, built });
  const left = (BigInt(record.atoms) - BigInt(built.feeAtoms)).toString();
  // Leaving while a join of this wallet still waits for the network: that join
  // then puts the wallet in its pool, and the review says so.
  let waiting = [];
  if (!built.repointed) {
    try { waiting = (await stakeRecords.waitingRecords(stakeCtx(), { except: record.txid })).map((w) => w.signer); } catch {}
  }
  return { id, kind, waiting, signer: built.repointed ? String(rotateTo).trim().toLowerCase() : record.signer, from: record.signer,
           feeAtoms: String(built.feeAtoms), [built.repointed ? 'keeps' : 'back']: left, vsize: built.vsize,
           signing: built.signing, expiry: built.expiryHeight ?? null };
}

export function dropRecordReview(id) { recordReviews.delete(id); }

/// A review confirmed: a join is sent only if it is still the one to send
/// (`commitJoinOnce`: under the join lock, with no other join stored and no
/// delegation live on a complete read); a move or a leave as built.
export async function confirmRecordReview(id) {
  const r = recordReviews.get(id);
  if (!r) throw new Error('this review has expired; open it again');
  recordReviews.delete(id);
  if (r.kind === 'join') {
    const ctx = { ...stakeCtx(), hints: () => r.hints };
    const { createTxid } = await stakeRecords.commitJoinOnce(ctx, r.p);
    await forgetStakedSum();
    return { kind: 'join', txid: createTxid, authorizationTxid: r.p.authTxid, recordAtoms: String(r.p.recordAtoms),
             feeAtoms: String(r.p.createFee), vsize: r.p.createVsize, expiry: r.p.expiry, keyCoin: !!r.p.keyCoin };
  }
  const { txid } = await broadcastRaw({ hex: r.built.rawHex });
  await forgetStakedSum();
  return { kind: r.kind, txid, repointed: r.built.repointed, signing: r.built.signing, feeAtoms: String(r.built.feeAtoms),
           vsize: r.built.vsize, expiry: r.built.expiryHeight ?? null, outValue: r.built.outValue };
}

/// Move to another pool, or leave. `rotateTo` null means leave.
///
/// Moving spends the old record and creates the new one in ONE transaction:
/// consensus permits at most one live record per staking key, so leaving and
/// re-joining as two loose transactions could be mined in the order that leaves
/// two live records, which invalidates the block carrying the second. The new
/// record carries the staking key's statement, made at the tip.
///
/// The spend is signed for the block after the tip, the way the network signs
/// stake records there; without a tip it is not built at all.
export async function buildSpend(record, rotateTo) {
  requireSupport();
  if (!record) throw new Error('this wallet is not delegating');
  if (!record.confirmed) throw new Error('the last delegation change has not confirmed yet; wait for it');
  const target = rotateTo ? checkSigner(rotateTo) : null;
  if (target && target === record.signer) throw new Error('you are already delegating to that pool');

  const tip = await tipHeight();
  if (!tip) throw new Error('could not read the chain height, which decides how this must be signed; try again');
  const network = getNetwork();
  const v2 = RECORDS_V2_HEIGHT ?? undefined;
  const signing = lwk.stakeRecordSigning(network, tip, v2);
  for (let k = 1; k <= SIGNING_MARGIN; k++) {
    if (lwk.stakeRecordSigning(network, tip + k, v2) !== signing) {
      const change = tip + k + 1;   // the first block signed the other way
      throw new Error(`block ${change} changes how the network signs stake records, and a spend signed now `
        + `could miss the blocks before it; try again once block ${change - 1} is mined`);
    }
  }

  const ctx = stakeCtx();
  const deleg = { ...record, atoms: BigInt(record.atoms) };
  if (target) {
    await rememberSigner(target);
    return stakeRecords.buildMove(ctx, deleg, target);
  }
  // Leaving needs somewhere to put the record's coins: a fresh address of this
  // wallet, unblinded, because the record spend creates an explicit output.
  const reclaim = getWollet().address(undefined).address().toUnconfidential().toString();
  return stakeRecords.buildLeave(ctx, deleg, reclaim);
  // Either answers { rawHex, txid, outValue, repointed, signing, expiryHeight?, feeAtoms, vsize }.
}

// ---- stakes: listed, counted, unbonded and withdrawn -------------------------
//
// Every decision about a stake is the web wallet's stake-records.js (vendored,
// byte for byte): where the chain holds a stake of this key under either lock
// (`findStakes`), where it stands (`stakeState`: a height lock is judged by the
// tip's height, a time lock by the tip's median time, a claim by the tip's
// Bitcoin anchor), and the kit's transactions that move it (`buildUnbond`, its
// fee out of the stake and capped at 1% of it, and `buildClaim`). This module
// hands it the extension's context and keeps what the popup shows.

/// The stakes of this wallet's key that it has seen, kept in the service
/// worker's storage shim as the web wallet keeps them in localStorage: one entry
/// per bond, { pubkey, csv, txid, atoms, time, unbond?, claim? }. Keyed by the
/// staking key, so each wallet keeps its own.
const stakesKey = (pub) => 'ext.stakes.' + pub;

async function anchorOf(hash) {
  const r = await fetch(ANCHOR_URL + hash, { cache: 'no-store' });
  if (!r.ok) return null;
  const a = await r.json();
  return a && a.anchorheight != null ? Number(a.anchorheight) : null;
}

/// The context stake-records.js runs in, built from this wallet. The extension
/// finds its delegation record itself (`findDelegation` above); where that
/// module reads it (a strict read before a join or a question), the board's
/// signers are given as hints.
///
/// The join in flight is kept per staking key (the web wallet's page holds one
/// wallet, the extension's storage outlives a removed one), and the join's
/// payment, which spends this wallet's coins, is applied to the wallet when it
/// is sent, as any payment of the wallet's is.
export function stakeCtx() {
  const pub = getSigner().stakerPublicKey();
  const store = keyedStore(globalThis.localStorage, pub);
  return {
    lwk,
    network: getNetwork(),
    mnemonic: () => { const m = getMnemonic(); if (!m) throw new Error('the wallet is locked'); return m; },
    stakerPublicKey: () => pub,
    stakerScript: () => stakerScript(pub),
    esplora: (p) => fetch(ESPLORA + p, { cache: 'no-store' }),
    broadcast: async (hex) => {
      let own = false;
      try { own = JSON.parse(store.getItem(stakeRecords.PENDING_JOIN_KEY) || 'null')?.authHex === hex; } catch {}
      return (own ? await broadcastOwnHex(hex) : await broadcastRaw({ hex })).txid;
    },
    signAuthorization,
    tipHeight,
    recordsV2Height: RECORDS_V2_HEIGHT ?? undefined,
    feeRate: Number(FEE_RATE_SAT_KVB),
    // The wallet's own transactions; `outgoing` marks one it sent (findKeyCoins
    // counts a coin at the staking key as a join's only when this wallet paid it).
    walletTxs: () => {
      const out = [];
      let txs = []; try { txs = getWollet().transactions(); } catch {}
      for (const wtx of txs) {
        try { out.push({ txid: wtx.txid().toString(), hex: wtx.tx().toString(), height: wtx.height() ?? null, outgoing: wtx.txType() === 'outgoing' }); } catch {}
      }
      return out;
    },
    // Joins take turns (stakeRecords.joinLocked); every join is sent from the service worker.
    locks: (typeof navigator !== 'undefined' && navigator.locks) ? navigator.locks : null,
    hints: () => [[], []],
    anchorHeightOf: anchorOf,
    spendAnchorHeight: async () => {
      const r = await fetch(ESPLORA + '/blocks/tip/hash', { cache: 'no-store' });
      if (!r.ok) return null;
      return anchorOf((await r.text()).trim());
    },
    unbondDepth: UNBOND_ANCHOR_DEPTH,
    store,
    stakesKey: stakesKey(pub),
  };
}

/// The store stake-records.js keeps its state in, with the join in flight
/// under a key of its own for each staking key.
export function keyedStore(base, pub) {
  const k = (key) => (key === stakeRecords.PENDING_JOIN_KEY ? `${key}.${pub}` : key);
  return {
    getItem: (key) => base.getItem(k(key)),
    setItem: (key, v) => base.setItem(k(key), v),
    removeItem: (key) => base.removeItem(k(key)),
  };
}

function readStakes(ctx) {
  try { return JSON.parse(ctx.store.getItem(ctx.stakesKey) || '[]'); } catch { return []; }
}

const STAKED_KEY = 'ext.staked';   // { [stakerKey]: { at, atoms, stakes, delegation, waiting } }

/// Every stake of this wallet's key, under either lock, with where it stands:
/// the chain's stakes this wallet has not seen are added first (a restore, or a
/// stake bonded from the same phrase in another wallet), a stake claimed back is
/// dropped, and the sum still the holder's is kept for the balance
/// (`stakedSum`). Amounts are strings.
export async function listStakes() {
  if (!stakeRecords.unbondingSupported(lwk)) return { supported: false, stakes: [] };
  const ctx = stakeCtx();
  try {
    const found = [];
    for (const csv of stakeRecords.STAKE_CSVS) found.push(...await stakeRecords.findStakes(ctx, csv));
    const cur = readStakes(ctx);
    const have = new Set(cur.map((s) => s.txid));
    const add = found.filter((f) => !have.has(f.txid));
    if (add.length) ctx.store.setItem(ctx.stakesKey, JSON.stringify([...cur, ...add]));
  } catch { /* the explorer could not be read: the stakes kept here are still shown */ }
  const tip = await tipHeight();
  const out = [];
  const claimed = new Set();
  for (const s of readStakes(ctx)) {
    let state = null;
    if (tip > 0) {
      try { state = await stakeRecords.stakeState(ctx, s, tip); } catch { /* transient: shown as last kept */ }
    }
    if (state && state.state === 'claimed') { claimed.add(s.txid); continue; }
    out.push({
      txid: s.txid, csv: s.csv, timeLock: stakeRecords.isTimeCsv(s.csv), lock: lockWords(s.csv),
      atoms: String(s.atoms), held: heldAtoms(s, state).toString(),
      state: state ? state.state : 'unread',
      maturesAt: state && state.maturesAt != null ? state.maturesAt : null,
      maturesAtTime: state && state.maturesAtTime != null ? state.maturesAtTime : null,
      tipTime: state && state.tipTime != null ? state.tipTime : null,
      claimableAt: state && state.claimableAt != null ? state.claimableAt : null,
      spendAnchor: state && state.spendAnchor != null ? state.spendAnchor : null,
      unbondTxid: (state && state.unbonding && state.unbonding.txid) || (s.unbond && s.unbond.txid) || null,
      claimTxid: (state && state.claim) || (s.claim && s.claim.txid) || null,
      withdraw: !!s.withdraw,
    });
  }
  // A stake claimed back is in the wallet: it is forgotten here. Re-read before
  // writing, so a step recorded while this ran is kept.
  if (claimed.size) ctx.store.setItem(ctx.stakesKey, JSON.stringify(readStakes(ctx).filter((s) => !claimed.has(s.txid))));
  return { supported: true, stakes: out, tip };
}

/// The Sequence token this wallet holds at its staking key: each stake still
/// the holder's and the delegation record. Read from the chain when what was
/// last read is older than `maxAgeMs`; with Infinity, never (null when nothing
/// was read yet).
export async function stakedSum({ maxAgeMs = 5 * 60_000, board = undefined } = {}) {
  let pub;
  try { pub = getSigner().stakerPublicKey(); } catch { return null; }
  const all = (await stGet('local', STAKED_KEY)) || {};
  const last = all[pub];
  if (last && Date.now() - last.at < maxAgeMs) return last;
  if (maxAgeMs === Infinity) return null;   // only what was read before, and nothing was
  let stakes = 0n, delegation = 0n;
  try {
    const l = await listStakes();
    // The explorer did not answer: what was read before stands.
    if (!l.tip) return last || null;
    for (const s of l.stakes) stakes += BigInt(s.held);
  } catch { return last || null; }
  let waiting = 0n;
  try {
    // A join in flight is finished first, so the record it creates is found.
    await resumeJoin();
    const d = await findDelegation(board === undefined ? await fetchPools().catch(() => null) : board);
    if (d) delegation = BigInt(d.atoms);
    // What an earlier join set aside at the staking key and no record spent:
    // it left the wallet's coins, and the wallet's scan does not watch that
    // address, so it is counted here.
    else waiting = await waitingAtoms();
  } catch { /* counted as last read */ if (last) { delegation = BigInt(last.delegation || 0); waiting = BigInt(last.waiting || 0); } }
  const v = { at: Date.now(), atoms: (stakes + delegation + waiting).toString(), stakes: stakes.toString(),
              delegation: delegation.toString(), waiting: waiting.toString() };
  all[pub] = v;
  await stSet('local', STAKED_KEY, all);
  return v;
}
/// The staked sum is read again at the next balance.
export async function forgetStakedSum() {
  try {
    const pub = getSigner().stakerPublicKey();
    const all = (await stGet('local', STAKED_KEY)) || {};
    if (all[pub]) { all[pub].at = 0; await stSet('local', STAKED_KEY, all); }
  } catch {}
}

// Reviews shown in the popup before anything is signed: what an unbond or a
// withdrawal will be, worked out from the stake's state alone. The transaction is
// built and signed only once the review is confirmed, and broadcast only if it
// moves exactly what the review showed.
const reviews = new Map();
let nextReview = 1;

async function stakeStateOf(txid) {
  const ctx = stakeCtx();
  const entry = readStakes(ctx).find((s) => s.txid === txid);
  if (!entry) throw new Error('this wallet has no stake ' + txid);
  const tip = await stakeRecords.chainTip(ctx);
  return { ctx, entry, state: await stakeRecords.stakeState(ctx, entry, tip) };
}

/// The review of an unbond: the stake, the fee (out of the stake, at most 1% of
/// it) and what goes into the unbonding output.
export async function prepareUnbond(txid) {
  const { state } = await stakeStateOf(txid);
  if (state.state !== 'unbondable') throw new Error('this stake cannot be unbonded yet');
  const value = BigInt(state.stake.value);
  let fee = stakeRecords.feeFor({ feeRate: Number(FEE_RATE_SAT_KVB) }, 'unbond');
  const cap = BigInt(lwk.unbondFeeCap(state.stake.value));
  if (fee > cap) fee = cap;
  const id = 'u' + nextReview++;
  const review = { id, kind: 'unbond', txid, stake: value.toString(), fee: fee.toString(), unbonding: (value - fee).toString(),
    depth: UNBOND_ANCHOR_DEPTH };
  reviews.set(id, review);
  return review;
}

/// The review of a withdrawal: the unbonding output back to a fresh unblinded
/// address of this wallet, less the fee.
export async function prepareClaim(txid) {
  const { state } = await stakeStateOf(txid);
  if (state.state !== 'claimable') throw new Error('this stake cannot be withdrawn yet');
  const value = BigInt(state.unbonding.value);
  const fee = stakeRecords.feeFor({ feeRate: Number(FEE_RATE_SAT_KVB) }, 'claim');
  const address = getWollet().address(undefined).address().toUnconfidential().toString();
  const id = 'c' + nextReview++;
  const review = { id, kind: 'claim', txid, unbonding: value.toString(), fee: fee.toString(), out: (value - fee).toString(), address };
  reviews.set(id, review);
  return review;
}

export function dropStakeReview(id) { reviews.delete(id); }

/// The review confirmed: the transaction built and signed now, against the chain
/// as it is now, and broadcast only if it moves what the review showed.
export async function confirmStakeStep(id) {
  const r = reviews.get(id);
  if (!r) throw new Error('this review has expired; open it again');
  reviews.delete(id);
  const { ctx, state } = await stakeStateOf(r.txid);
  let built;
  if (r.kind === 'unbond') {
    built = await stakeRecords.buildUnbond(ctx, state);
    if (String(built.unbondingValue) !== r.unbonding) {
      throw new Error(`the unbond would put ${built.unbondingValue} in the unbonding output, not the ${r.unbonding} shown; nothing was broadcast`);
    }
  } else {
    built = await stakeRecords.buildClaim(ctx, state, r.address);
    if (String(built.outValue) !== r.out) {
      throw new Error(`the withdrawal would pay ${built.outValue}, not the ${r.out} shown; nothing was broadcast`);
    }
  }
  const txid = await stakeRecords.broadcastStep(ctx, r.txid, r.kind, built);
  await forgetStakedSum();
  return { txid, signing: built.signing };
}


// ---- an idle stake ------------------------------------------------------------
//
// This wallet bonds no stake itself, and the web wallet and Ambra bond theirs
// with no committee signing key, so a stake of this key earns only while a
// pool makes blocks with its weight. The rules and words are the web wallet's
// (vendor/idle-stake.js); this is the service worker's half: it answers the
// question to ask, keeps the owner's answer once it is carried out, and names
// the steps due for a stake set to be taken back. It signs nothing by itself.

const askedOf = (ctx) => { try { return JSON.parse(ctx.store.getItem(idleStake.askedKey(ctx.stakerPublicKey())) || 'null'); } catch { return null; } };

/// The stakes kept, and their states read now ({ supported, stakes, states,
/// complete, tip }): complete only when every stake was read.
async function readStakeStates() {
  const l = await listStakes();
  const states = new Map(l.stakes.map((x) => [x.txid, x]));
  const complete = !!l.tip && l.stakes.every((x) => x.state !== 'unread');
  return { ...l, states, complete };
}

/// The board, fetched now, and its signers as probe groups; the strict read of
/// the delegation they make possible (a failed lookup throws, never "none").
async function strictDelegation(ctx) {
  const board = await fetchPools();
  const groups = await probeGroups(board);
  return { board, delegation: await stakeRecords.findDelegation({ ...ctx, hints: () => groups }, { strict: true }) };
}

/// The question to ask now, or null: asked only on a complete reading (every
/// stake read, the board fetched now, the delegation read with every lookup
/// answered), and only about stakes not answered before (`toAsk`). Answers
/// `{ idle: [{ txid, atoms, state }], total, pools, networkWeight,
/// target: { txid, atoms, unlocked, at } }`: the one stake Take back acts on;
/// amounts as strings and `at` (when its lock passes) in milliseconds.
export async function idleQuestion() {
  if (!supported() || !stakeRecords.unbondingSupported(lwk)) return null;
  const ctx = stakeCtx();
  const inFlight = pendingJoin(ctx) != null;
  const r = await readStakeStates();
  if (!r.complete) return null;
  if (!idleStake.shouldAsk(idleStake.idleStakes({ stakes: r.stakes, states: r.states, delegation: null, joinInFlight: inFlight }), askedOf(ctx))) return null;
  let board, delegation;
  try { ({ board, delegation } = await strictDelegation(ctx)); } catch { return null; }
  const idle = idleStake.toAsk(idleStake.idleStakes({ stakes: r.stakes, states: r.states, delegation, joinInFlight: inFlight }), askedOf(ctx));
  if (!idle.length) return null;
  const plan = idleStake.withdrawPlan(idle, r.states);
  const blockMs = Number(board.block_seconds || 60) * 1000;
  const pools = idleStake.poolsToOffer(board).map((p) => ({ ...p, verdict: idleStake.poolVerdict(p) }));
  // Taking back acts on one stake, named when there are several: the first whose
  // lock has passed, else the first still locked. The others stay unanswered.
  const target = plan.now[0] || plan.later[0];
  return {
    idle: idle.map((x) => ({ txid: x.txid, atoms: x.held, state: x.state })),
    total: idle.reduce((n, x) => n + BigInt(x.held), 0n).toString(),
    pools,
    networkWeight: String(board.network_weight || '0'),
    target: {
      txid: target.txid, atoms: target.held, unlocked: plan.now.length > 0,
      at: target.maturesAtTime ? target.maturesAtTime * 1000 : Date.now() + Math.max(0, Number(target.maturesAt) - r.tip - 1) * blockMs,
    },
  };
}

/// Whether this wallet is in a pool, read completely now: the question's Join
/// reads it again when pressed. Answers { delegated } or throws.
export async function delegationNow() {
  const { delegation } = await strictDelegation(stakeCtx());
  return { delegated: !!delegation };
}

/// Set or clear the reminder of stakes set to be taken back (`withdraw`).
export function setStakeFlag(txids, withdraw) {
  const ctx = stakeCtx();
  const ids = new Set(txids);
  ctx.store.setItem(ctx.stakesKey, JSON.stringify(readStakes(ctx).map((s) => {
    if (!ids.has(s.txid)) return s;
    if (withdraw) return { ...s, withdraw: true };
    const { withdraw: _w, ...rest } = s; return rest;
  })));
  return { ok: true };
}

/// The owner's answer, kept per stake once it is carried out (`recordAnswer`):
/// 'join', 'in-pool', 'take-back', 'take-back-later' or 'later'. With
/// `withdraw`, those stakes are set to be taken back.
export function answerIdle({ txids, answer, withdraw = [] }) {
  const ctx = stakeCtx();
  ctx.store.setItem(idleStake.askedKey(ctx.stakerPublicKey()), JSON.stringify(idleStake.recordAnswer(askedOf(ctx), txids, answer)));
  if (withdraw.length) setStakeFlag(withdraw, true);
  return { ok: true };
}

/// The steps due for the stakes set to be taken back, for the popup to show as
/// their own reviews (`idleStake.withdrawDue`): `[{ txid, step }]`. The reminders
/// no longer due (a delegation is live while the stake still counts, or the
/// stake is back or gone) are dropped here without a word. Read completely, or
/// nothing is due.
export async function withdrawDue() {
  if (!stakeRecords.unbondingSupported(lwk)) return [];
  const ctx = stakeCtx();
  if (!readStakes(ctx).some((s) => s.withdraw)) return [];
  const r = await readStakeStates();
  let delegation;
  try { ({ delegation } = await strictDelegation(ctx)); } catch { return []; }
  const { due, drop } = idleStake.withdrawDue({ stakes: readStakes(ctx), states: r.states, delegation });
  if (drop.length) setStakeFlag(drop, false);
  return due;
}

/// What the wallet carries on by itself while it is unlocked: the join in
/// flight finished (sent again as stored, or rebuilt from the coin it paid once
/// its statement nears expiry). Stakes are never moved by themselves.
export async function upkeep() {
  return { joined: await resumeJoin() };
}
