// SEQUENTIA staking pools, from the extension.
//
// What this offers is DELEGATION: lend the stake weight this wallet's staking
// key already carries to a pool, move it between pools, and take it back; and
// the stakes of that key, however they were bonded (the web wallet and Ambra bond
// with the network's minimum time lock; older stakes have a height lock): listed,
// counted in the balance, taken back once their lock has passed and returned to
// the wallet once that wait is over. It does not bond new stakes, and it does not
// offer running a pool.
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
//     record is a separate small output (stakeRecords.joinRecordAtoms: enough for
//     its moves at the rate in force) that comes back, less the fees of the
//     transactions that spent it, on leaving;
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
// Leaving needs only this wallet's own key, so it is never gated on the pool
// board being reachable; a membership that cannot pay even the network's minimum
// fee to leave says so (stakeRecords.LEAVE_UNAFFORDABLE), and the stake can
// still be taken back.

import * as lwk from '../pkg/lwk_wasm.js';
import { btc } from '../vendor/btc.js';
import { BASE, ESPLORA, RECORDS_V2_HEIGHT, UNBOND_ANCHOR_DEPTH, ANCHOR_URL } from './config.js';
import {
  getSigner, getWollet, getMnemonic, getNetwork, getPolicyHex, withWollet, signPset, broadcastRaw, broadcastOwnHex, syncFresh,
} from './engine.js';
import { stGet, stSet } from './util.js';
import * as stakeRecords from '../vendor/stake-records.js';
import * as idleStake from '../vendor/idle-stake.js';
import * as A from './assets.js';
import { heldAtoms, lockWords } from './stake-view.js';
// Kept in its own module, free of the wasm engine, so the copy that IS the
// delegator's protection can be unit-tested.
export { delegationWarnings as warnings } from './staking-warnings.js';

export const POOLS_URL = BASE + '/pools/pools.json';

/// The rate a staking transaction pays, in atoms of the Sequence token per 1000
/// vbytes: the reference rate at tSEQ's rate on the node, as every other tSEQ
/// send of this wallet pays it (`A.policyFeeRate`). tSEQ's rate itself
/// (reference units per 1e8 atoms) prices the node's minimum and its dust, which
/// the shared module reads as `policyRate`. Read from the node before each review.
export function stakingFeeRate() { return A.policyFeeRate(); }
// tSEQ's rate, read from the node again when what was read is older than `maxAgeMs`
// (0: now): before every review and every Confirm, and before anything that prices a
// threshold. No staking step is planned, and no kept join is sent again, before this
// worker's first successful read (`ratesRead`, the shared module's gate); a read that
// failed or timed out (A.fetchFeeRates) is never taken for a fresh one, and the rates
// read before stand. `ratesFailed`: the last attempt failed with nothing read yet.
const RATES = { read: false, failed: false, at: 0 };
export function ratesState() { return { read: RATES.read, failed: RATES.failed }; }
export async function freshRates(maxAgeMs = 60_000) {
  if (RATES.read && Date.now() - RATES.at <= maxAgeMs) return true;
  const ok = await A.fetchFeeRates();
  if (ok) { RATES.read = true; RATES.failed = false; RATES.at = Date.now(); }
  else if (!RATES.read) RATES.failed = true;
  return ok;
}
export function stakingPolicyRate() { return Number(A.feeRateFor(getPolicyHex())); }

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


/// This wallet's live membership, or null: the shared finder
/// (`stakeRecords.findDelegation`), with every pool on the board and every
/// signer this device used as hints. It reads the staking key's history, the
/// wallet's own transactions and the kept join, and follows a spent membership
/// to the one that spent it, so a membership moved elsewhere, restored onto this
/// device, or held by a pool off the board is still found. With `strict`, a
/// lookup that does not answer throws instead of reading as "none".
export async function findDelegation(board, { strict = false } = {}) {
  if (!supported()) return null;
  const ctx = stakeCtx();
  const groups = await probeGroups(board);
  return stakeRecords.findDelegation({ ...ctx, hints: () => groups }, { strict });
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
    .feeRate(stakingFeeRate())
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

/// The payment to the staking key a join spends, planned unsigned at the rate in
/// force for the join's review: its fee is read from the build and its coins are
/// named, so Confirm signs exactly this (`signPlannedAuthorization`) or nothing.
async function planAuthorization(controller, atoms) {
  return withWollet(async () => {
    const pset = getNetwork().txBuilder().addRecordAuthorization(controller, atoms)
      .feeRate(stakingFeeRate()).finish(getWollet());
    const policy = getPolicyHex();
    let fee = 0n;
    for (const o of pset.outputs()) {
      try { if (o.scriptPubkey().bytes().length === 0 && o.asset() && o.asset().toString() === policy) fee += BigInt(o.amount()); } catch {}
    }
    const inputs = pset.inputs().map((i) => ({ txid: i.previousTxid().toString(), vout: Number(i.previousVout()) }));
    return { atoms, fee, inputs, pset: pset.toString() };
  });
}
/// On Confirm: the planned payment signed as it was shown, while its coins are still
/// this wallet's and unspent; otherwise the review is out of date and nothing is signed.
async function signPlannedAuthorization(plan) {
  const have = await withWollet(async () => {
    try { return new Set(getWollet().utxos().map((u) => { const o = u.outpoint(); return o.txid().toString() + ':' + o.vout(); })); }
    catch { return new Set(); }
  });
  if (!plan.inputs.every((i) => have.has(i.txid + ':' + i.vout))) {
    const e = new Error(stakeRecords.STEP_CHANGED); e.code = 'step-changed'; e.why = 'coin'; throw e;
  }
  const signed = await signPset(plan.pset);
  return withWollet(async () => {
    const tx = getWollet().finalize(new lwk.Pset(signed)).extractTx();
    let fee = null;
    try { fee = BigInt(tx.fee(getNetwork().policyAsset())); } catch {}
    return { hex: tx.toString(), txid: tx.txid().toString(), fee };
  });
}

/// What this wallet paid to its staking key and no record spent
/// (`stakeRecords.keptKeyCoins`: only coins of transactions this wallet sent,
/// never a pool's payouts or anyone else's payment there), whether or not a
/// membership is live: `{ atoms, joinable, cosigned }`, `joinable` when the next
/// join can be finished from one of them; `cosigned`, what reached the key in a
/// payment this wallet signed beside others' inputs, counted but never joined.
export async function keptCoins(ctx = null) {
  await freshRates();
  ctx = ctx || stakeCtx();
  let atoms = 0n, joinable = false, cosigned = 0n;
  for (const c of await stakeRecords.keptKeyCoins(ctx)) {
    if (c.cosigned) { cosigned += BigInt(c.atoms); continue; }
    atoms += BigInt(c.atoms); if (c.joinable) joinable = true;
  }
  return { atoms, joinable, cosigned };
}
export async function waitingAtoms(ctx = null) { const k = await keptCoins(ctx); return k.atoms + k.cosigned; }

/// Finish or retire the join in flight (`stakeRecords.resumeJoin`): sent again
/// while its statement is fresh, built again from the coin it paid once that
/// statement has expired or is about to. Answers what it did ('none' when
/// there is nothing to do, or when the explorer cannot be read now).
export async function resumeJoin(ctx = null) {
  if (!supported()) return 'none';
  try {
    await freshRates();
    // Its strict read of a live membership (nothing of a kept join is sent beside
    // one) probes every pool on the board and every signer this device used.
    if (!ctx) {
      const groups = await probeGroups(await fetchPools().catch(() => null));
      ctx = { ...stakeCtx(), hints: () => groups };
    }
    return await stakeRecords.resumeJoin(ctx);
  }
  catch (e) { console.warn('[staking] the join in flight could not be finished now:', (e && e.message) ?? e); return 'none'; }
}

// Reviews: every staking step is planned without signing anything (the shared
// module's plan*), from this worker's rates, and held here under a random id with
// what its card shows. Confirm reads the rates again, then signs the step and checks
// it against its plan (execute*): the coin it named, what it keeps with the pool, a
// fee no higher than shown. When that can no longer be done, nothing is sent and the
// popup opens the review again with today's figures (`stakeRecords.STEP_CHANGED`). A
// refusal by the network reads in plain words (`stakeRecords.refusalWords`), never
// the node's own. A review lives REVIEW_MS, is dropped when the wallet locks, and a
// confirm is refused (nothing sent) unless it names what its card showed, for the
// wallet open now (`takeReview`).
const recordReviews = new Map();
export const REVIEW_MS = 10 * 60_000;
const newReviewId = () => crypto.randomUUID();
import { REVIEW_GONE, REVIEW_MISMATCH, WALLET_LOCKED, WALLET_LOCKED_READ, JOIN_KEPT } from './stake-texts.js';
export { REVIEW_GONE, REVIEW_MISMATCH, WALLET_LOCKED, WALLET_LOCKED_READ, JOIN_KEPT };
function takeReview(map, id, shown, keys) {
  const r = map.get(id);
  if (!r || Date.now() - r.at > REVIEW_MS) { map.delete(id); throw new Error(REVIEW_GONE); }
  let pub = null; try { pub = getSigner().stakerPublicKey(); } catch {}
  if (!pub || !getMnemonic()) throw new Error(WALLET_LOCKED);
  if (r.pub !== pub || !shown || keys.some((k) => String(shown[k] ?? '') !== String(r.shown[k] ?? ''))) throw new Error(REVIEW_MISMATCH);
  map.delete(id);
  return r;
}
/// Every review is dropped: the wallet locked.
export function dropAllReviews() { recordReviews.clear(); reviews.clear(); }

// The network's refusal, in plain words; anything else as it was.
function plainRefusal(e) {
  const w = stakeRecords.refusalWords(e);
  if (!w) return e;
  const p = new Error(w); p.code = 'refused'; p.cause = e; return p;
}
async function sendStep(hex) {
  try { return (await broadcastRaw({ hex })).txid; } catch (e) { throw plainRefusal(e); }
}

/// What a join takes from the wallet's coins now: the membership's amount and the
/// record's fee, and the payment's fee as its unsigned build prices it; nothing
/// when a coin this wallet already paid to its staking key can be used instead.
/// For default mode's check that it is not vesting tSEQ.
export async function joinCostAtoms() {
  await freshRates(0);
  const ctx = stakeCtx();
  if (await stakeRecords.joinableKeyCoin(ctx).catch(() => null)) return 0n;
  const atoms = stakeRecords.joinRecordAtoms(ctx) + stakeRecords.feeFor(ctx, 'create');
  const pay = await planAuthorization(ctx.stakerPublicKey(), atoms);
  return atoms + BigInt(pay.fee);
}

/// The review of a join, planned without signing: the delegation read again now
/// (a record made meanwhile from another page or device would make this one
/// refused); a coin this wallet paid to its staking key used when it can pay for
/// the join and leave the record its next step (`joinableKeyCoin`), replacing a
/// retired join's waiting record and what was built on it when that is the coin;
/// otherwise the payment to the staking key, built unsigned. Answers `{ id, kind,
/// signer, kept, fee, coin, recordAtoms, createFee, paymentFee, keyCoin, replaces }`,
/// amounts as strings; `kind`, `signer`, `kept`, `fee` and `coin` are what a
/// confirm names.
export async function prepareJoinReview(signerPubkey) {
  requireSupport();
  await freshRates(0);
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
  // The payment is planned from the wallet's coins as a scan begun now finds them,
  // as every spend of this wallet is: a worker just restarted holds none yet.
  await syncFresh();
  const keyCoin = await stakeRecords.joinableKeyCoin(ctx);
  const plan = await stakeRecords.planJoin(ctx, target, { keyCoin });
  const paymentFee = plan.payment && plan.payment.fee != null ? BigInt(plan.payment.fee) : 0n;
  const coin = plan.keyCoin ? `${plan.keyCoin.txid}:${plan.keyCoin.vout}`
    : (plan.payment.inputs || []).map((i) => `${i.txid}:${i.vout}`).join(',');
  const shown = { kind: 'join', signer: plan.signer, kept: String(plan.recordAtoms), fee: String(plan.createFee + paymentFee), coin };
  const id = newReviewId();
  recordReviews.set(id, { kind: 'join', plan, hints: groups, shown, pub: ctx.stakerPublicKey(), at: Date.now() });
  return { id, ...shown, recordAtoms: String(plan.recordAtoms), createFee: String(plan.createFee),
           paymentFee: plan.payment ? String(paymentFee) : null,
           keyCoin: plan.keyCoin ? String(plan.keyCoin.atoms) : null, replaces: plan.replaces };
}

/// What a move or a leave may be built on: the membership confirmed, a different
/// pool, and not within SIGNING_MARGIN blocks of the height where record
/// signatures change.
async function spendGuard(record, target) {
  requireSupport();
  if (!record) throw new Error('this wallet is not delegating');
  if (!record.confirmed) throw new Error('the last delegation change has not confirmed yet; wait for it');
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
}
const asDeleg = (record) => record && ({ ...record, atoms: BigInt(record.atoms) });
// Leaving needs somewhere to put the record's coins: a fresh address of this
// wallet, unblinded, because the record spend creates an explicit output.
const reclaimAddress = () => getWollet().address(undefined).address().toUnconfidential().toString();

/// The review of a move (`rotateTo`) or a leave (null), planned without signing:
/// a move pays its fee at the shared size, a leave at most that (stakeRecords
/// planMove / planLeave). A move the membership cannot afford is refused before
/// anything is planned (`stakeRecords.MOVE_UNAFFORDABLE`). Answers `{ id, kind,
/// signer, record, fee, from, keeps | back, waiting }`; `kind`, `signer`,
/// `record` and `fee` are what a confirm names.
export async function prepareSpendReview(rotateTo) {
  await freshRates(0);
  let board = null;
  try { board = await fetchPools(); } catch {}
  const record = await findDelegation(board, { strict: true });
  const target = rotateTo ? checkSigner(rotateTo) : null;
  await spendGuard(record, target);
  const ctx = stakeCtx();
  if (target) await rememberSigner(target);
  const plan = target ? stakeRecords.planMove(ctx, asDeleg(record), target) : stakeRecords.planLeave(ctx, asDeleg(record));
  const shown = { kind: plan.kind, signer: target || record.signer, record: `${record.txid}:${record.vout}`, fee: String(plan.fee) };
  const id = newReviewId();
  recordReviews.set(id, { kind: plan.kind, plan, shown, pub: ctx.stakerPublicKey(), at: Date.now() });
  // Leaving while a join of this wallet still waits for the network: that join
  // then puts the wallet in its pool, and the review says so.
  let waiting = [];
  if (!target) {
    try { waiting = (await stakeRecords.waitingRecords(ctx, { except: record.txid })).map((w) => w.signer); } catch {}
  }
  return { id, ...shown, from: record.signer, waiting,
           [target ? 'keeps' : 'back']: String(target ? plan.kept : plan.back) };
}

export function dropRecordReview(id) { recordReviews.delete(id); }

/// A review confirmed: the rates read again, the step signed and checked against
/// its plan, then sent. A join is sent only if it is still the one to send
/// (`commitJoinOnce`: under the join lock, with no other join stored and no
/// delegation live on a complete read). What a failed join says is true of it:
/// kept (JOIN_KEPT) only while it is kept and can still be finished; the payment
/// made and the membership refused (JOIN_HALF, its coin waiting at the key);
/// otherwise the network's refusal in plain words, nothing moved.
export async function confirmRecordReview(id, shown) {
  const r = takeReview(recordReviews, id, shown, ['kind', 'signer', ...shownKeys(recordReviews.get(id))]);
  await freshRates(0);
  if (r.kind === 'join') {
    const ctx = { ...stakeCtx(), hints: () => r.hints };
    const p = await stakeRecords.executeJoin(ctx, r.plan);
    let createTxid;
    try { ({ createTxid } = await stakeRecords.commitJoinOnce(ctx, p)); }
    catch (e) {
      const kept = pendingJoin(ctx);
      if (kept && kept.createTxid === p.createTxid) { const k = new Error(JOIN_KEPT); k.code = 'join-kept'; k.cause = e; throw k; }
      // A refusal by the network, in plain words, before anything else: the explorer's error
      // carries a code of its own, which is not one of the shared module's.
      const plain = plainRefusal(e);
      if (plain !== e) throw plain;
      throw e;                             // the shared module's own words (JOIN_HALF, JOIN_PENDING, …)
    }
    await forgetStakedSum();
    return { kind: 'join', txid: createTxid, authorizationTxid: p.authTxid, recordAtoms: String(p.recordAtoms),
             feeAtoms: String(p.createFee), vsize: p.createVsize, expiry: p.expiry, keyCoin: !!p.keyCoin };
  }
  let board = null;
  try { board = await fetchPools(); } catch {}
  const record = await findDelegation(board, { strict: true });
  await spendGuard(record, r.kind === 'move' ? r.plan.target : null);
  const ctx = stakeCtx();
  const built = r.kind === 'move'
    ? await stakeRecords.executeMove(ctx, r.plan, asDeleg(record))
    : await stakeRecords.executeLeave(ctx, r.plan, asDeleg(record), reclaimAddress());
  const txid = await sendStep(built.rawHex);
  await forgetStakedSum();
  return { kind: r.kind, txid, repointed: r.kind === 'move', signing: built.signing, feeAtoms: String(built.feeAtoms),
           vsize: built.vsize, expiry: built.expiryHeight ?? null, outValue: built.outValue };
}
// What a confirm of this review must name, beyond its kind and pool.
function shownKeys(r) { return r && r.kind === 'join' ? ['kept', 'fee', 'coin'] : ['record', 'fee']; }

/// A move (`rotateTo`) or a leave (null), planned and signed at once, nothing
/// sent: for what has no review between the two (the regtest tools).
export async function buildSpend(record, rotateTo) {
  const target = rotateTo ? checkSigner(rotateTo) : null;
  await spendGuard(record, target);
  const ctx = stakeCtx();
  return target ? stakeRecords.buildMove(ctx, asDeleg(record), target)
    : stakeRecords.buildLeave(ctx, asDeleg(record), reclaimAddress());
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

/// The context stake-records.js runs in, built from this wallet. Where that
/// module reads the membership (`findDelegation`), callers that need every pool
/// probed give it the board's signers as hints.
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
    signAuthorization, planAuthorization, signPlannedAuthorization,
    tipHeight,
    recordsV2Height: RECORDS_V2_HEIGHT ?? undefined,
    // tSEQ's rate on the node, read when a transaction is priced, and the node's minimum at it.
    get ratesRead() { return RATES.read; },
    get feeRate() { return stakingFeeRate(); },
    get policyRate() { return stakingPolicyRate(); },
    // Reference units per 1e8 atoms of another asset (a fee paid in it by a step this
    // wallet replaces), as the node prices it; null when unpriced.
    assetRate: (hex) => { try { return Number(A.feeRateFor(hex)); } catch { return null; } },
    // The wallet's own transactions; `outgoing` marks one it sent and `allInputsMine`
    // one every input of which was this wallet's (findKeyCoins: only such a payment's
    // coin at the staking key is a join's; one co-signed beside others' inputs is not).
    walletTxs: () => {
      const out = [];
      let txs = []; try { txs = getWollet().transactions(); } catch {}
      for (const wtx of txs) {
        try {
          let allInputsMine = false;
          try { const ins = wtx.inputs(); allInputsMine = ins.length > 0 && ins.every((o) => o.get() != null); } catch { allInputsMine = false; }
          out.push({ txid: wtx.txid().toString(), hex: wtx.tx().toString(), height: wtx.height() ?? null,
                     outgoing: wtx.txType() === 'outgoing', allInputsMine });
        } catch {}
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

/// The store stake-records.js keeps its state in, with the join in flight and
/// a retired join under keys of their own for each staking key.
const PER_KEY = new Set([stakeRecords.PENDING_JOIN_KEY, stakeRecords.RETIRED_JOIN_KEY]);
export function keyedStore(base, pub) {
  const k = (key) => (PER_KEY.has(key) ? `${key}.${pub}` : key);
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
  // What a join lends a pool: every stake of the key still counting (idle-stake.js
  // countingAtoms), for the pools' shares with this stake in them (shareWith).
  const counting = out.filter((x) => x.state === 'bonded' || x.state === 'unbondable').reduce((n, x) => n + BigInt(x.held), 0n);
  return { supported: true, stakes: out, tip, counting: counting.toString() };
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
    const d = await findDelegation(board === undefined ? await fetchPools().catch(() => null) : board, { strict: true });
    if (d) delegation = BigInt(d.atoms);
    // What this wallet paid to its staking key and no membership spent: it left
    // the wallet's coins, and the wallet's scan does not watch that address, so
    // it is counted here, whether or not a membership is live.
    waiting = await waitingAtoms();
  } catch {
    // Could not read whether the wallet is in a pool: never taken for "not in a pool".
    // What was read before stands; with nothing read before, nothing is said.
    return last || null;
  }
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

// Take back (unbond) and Return to wallet (claim): planned without signing from
// the stake's state and this worker's rates (stakeRecords.planUnbond /
// planClaim), the fee at the shared size, the most it can be. Confirm reads the
// rates and the stake again, signs, and pays the fee for the size built, never
// more than shown (executeUnbond / executeClaim); a stake no longer as it was, or
// a fee now under the network's minimum, sends nothing and opens the review again.
const reviews = new Map();

async function stakeStateOf(txid) {
  const ctx = stakeCtx();
  const entry = readStakes(ctx).find((s) => s.txid === txid);
  if (!entry) throw new Error('this wallet has no stake ' + txid);
  const tip = await stakeRecords.chainTip(ctx);
  return { ctx, entry, state: await stakeRecords.stakeState(ctx, entry, tip) };
}

/// The review of a take-back: the stake, the fee (out of the stake, at most 1% of
/// it, at most what is shown) and at least what goes into the unbonding output.
export async function prepareUnbond(txid) {
  await freshRates(0);
  const { ctx, state } = await stakeStateOf(txid);
  if (state.state !== 'unbondable') throw new Error('this stake cannot be unbonded yet');
  const plan = stakeRecords.planUnbond(ctx, state);
  const id = newReviewId();
  const review = { id, kind: 'unbond', txid, stake: String(plan.amount), fee: String(plan.fee), unbonding: String(plan.amount - plan.fee),
    depth: UNBOND_ANCHOR_DEPTH };
  reviews.set(id, { kind: 'unbond', txid, plan, shown: { kind: 'unbond', txid, fee: review.fee }, pub: ctx.stakerPublicKey(), at: Date.now() });
  return review;
}

/// The review of a return: the unbonding output back to a fresh unblinded address
/// of this wallet, less a fee of at most what is shown.
export async function prepareClaim(txid) {
  await freshRates(0);
  const { ctx, state } = await stakeStateOf(txid);
  if (state.state !== 'claimable') throw new Error('this stake cannot be withdrawn yet');
  const plan = stakeRecords.planClaim(ctx, state);
  const address = reclaimAddress();
  const id = newReviewId();
  const review = { id, kind: 'claim', txid, unbonding: String(plan.amount), fee: String(plan.fee), out: String(plan.back), address };
  reviews.set(id, { kind: 'claim', txid, plan, address, shown: { kind: 'claim', txid, fee: review.fee }, pub: ctx.stakerPublicKey(), at: Date.now() });
  return review;
}

export function dropStakeReview(id) { reviews.delete(id); }

/// The review confirmed: the rates and the stake read again, the step signed and
/// checked against its plan, then sent. `shown`: what the card showed ({ kind,
/// txid of the stake, fee }); refused unless it is what the worker holds.
/// `remember`: the idle-stake question's answer this step carries out ({ txids,
/// answer, withdraw }), kept here once the step is sent, so a popup closed at that
/// moment loses nothing.
export async function confirmStakeStep(id, shown, remember = null) {
  const r = takeReview(reviews, id, shown, ['kind', 'txid', 'fee']);
  await freshRates(0);
  const { ctx, state } = await stakeStateOf(r.txid);
  const built = r.kind === 'unbond'
    ? await stakeRecords.executeUnbond(ctx, r.plan, state)
    : await stakeRecords.executeClaim(ctx, r.plan, state, r.address);
  let txid;
  try { txid = await stakeRecords.broadcastStep(ctx, r.txid, r.kind, built); } catch (e) { throw plainRefusal(e); }
  if (remember && Array.isArray(remember.txids) && remember.answer) {
    try { answerIdle(remember); } catch (e) { console.warn('[staking] the answer was not kept:', (e && e.message) ?? e); }
  }
  await forgetStakedSum();
  return { txid, signing: built.signing, feeAtoms: String(built.feeAtoms ?? ''), vsize: built.vsize ?? null };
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
  if (!r.complete) { console.warn('[staking] the idle question waits: not every stake was read'); return null; }
  if (!idleStake.shouldAsk(idleStake.idleStakes({ stakes: r.stakes, states: r.states, delegation: null, joinInFlight: inFlight }), askedOf(ctx))) return null;
  let board, delegation;
  try { ({ board, delegation } = await strictDelegation(ctx)); }
  catch (e) { console.warn('[staking] the idle question waits: the membership could not be read:', (e && e.message) ?? e); return null; }
  const idle = idleStake.toAsk(idleStake.idleStakes({ stakes: r.stakes, states: r.states, delegation, joinInFlight: inFlight }), askedOf(ctx));
  if (!idle.length) return null;
  const plan = idleStake.withdrawPlan(idle, r.states);
  const blockMs = Number(board.block_seconds || 60) * 1000;
  // Never a pool that would hold a third or more of all stake with this stake in it.
  const pools = idleStake.poolsToOffer(board, 3, { stake: BigInt(r.counting || '0') }).map((p) => ({ ...p, verdict: idleStake.poolVerdict(p) }));
  // With none to offer: whether pools make blocks but none fits, or none makes blocks.
  const noPool = pools.length ? null : idleStake.whyNoPool(board);
  // Taking back acts on one stake, named when there are several: the first whose
  // lock has passed, else the first still locked. The others stay unanswered.
  const target = plan.now[0] || plan.later[0];
  return {
    idle: idle.map((x) => ({ txid: x.txid, atoms: x.held, state: x.state })),
    total: idle.reduce((n, x) => n + BigInt(x.held), 0n).toString(),
    pools,
    noPool,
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
  // With the amount each notice names: the stake, or what its take-back left to return.
  return due.map((d) => ({ ...d, atoms: String((r.states.get(d.txid) || {}).held || '0') }));
}

/// What the wallet carries on by itself while it is unlocked: the join in
/// flight finished (sent again as stored, or rebuilt from the coin it paid once
/// its statement nears expiry). Stakes are never moved by themselves.
export async function upkeep() {
  return { joined: await resumeJoin() };
}
