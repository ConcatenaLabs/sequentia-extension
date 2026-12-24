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
  getSigner, getWollet, getMnemonic, getNetwork, getPolicyHex, withWollet, signPset, broadcastOwnHex, syncFresh,
  spendableCoins, setKnownRecords, setKeptTxids, setWalletChangeHook, walletTxList, ownUnconfirmed, withOwnTxsFreed, signPlannedPayment,
} from './engine.js';
import { stGet, stSet, fmtAtoms } from './util.js';
import * as stakeRecords from '../vendor/stake-records.js';
import * as idleStake from '../vendor/idle-stake.js';
import * as A from './assets.js';
import { heldAtoms, lockWords } from './stake-view.js';
import { migrateOldNotes as migrateNotes, keyedStore, dropLegacyJoins, claimLegacyNotice, validKnownRecord } from './stake-store.js';
export { keyedStore, dropLegacyJoins };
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
// threshold. No staking step is planned before this worker's first successful read
// (`ratesRead`, the shared module's gate); a read that failed or timed out
// (A.fetchFeeRates) is never taken for a fresh one, and the rates read before stand. `ratesFailed`: the last attempt failed with nothing read yet.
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
  // The shared check (stake-records.js delegationSupported) includes the staking address's coins in
  // the wallet: a kit without them would leave each join's coin there unseen and pay again at every
  // join, so staking is not offered with it.
  return stakeRecords.delegationSupported(lwk)
      && typeof lwk.TxBuilder === 'function'
      && typeof lwk.TxBuilder.prototype.addRecordAuthorization === 'function';
}

const hexOf = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

/// The staking public key of the unlocked wallet, or null when no wallet/signer is loaded.
function currentStakerKey() {
  const s = getSigner();
  return s ? s.stakerPublicKey() : null;
}

/// The scriptPubKey of the staking key's P2WPKH: where the authorization pays,
/// and the coin a record is created from. Returns null when no key is available.
export function stakerScript(controller) {
  if (!controller) return null;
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
/// (`stakeRecords.findDelegation`), via `/delegation/<controller>` at the
/// Esplora origin, verified on-chain at the bare delegation script and
/// followed forward along its spend chain, with fallback through the cached
/// record, signer hints, deferred wallet transactions, and the staking key's
/// P2WPKH history when `/delegation/<controller>` answers 404/405. Any lookup
/// or consistency failure throws rather than claiming no pool.
export async function findDelegation(board, { strict = false } = {}) {
  if (!supported()) return null;
  const gen = walletGen;
  const pub = currentStakerKey();
  const ctx = stakeCtx(pub);
  const groups = await probeGroups(board);
  const rec = await stakeRecords.findDelegation({ ...ctx, hints: () => groups }, { strict });
  if (walletGen === gen && pub && currentStakerKey() === pub) lastInForce = rec ? { pub, txid: rec.txid, vout: Number(rec.vout) } : null;
  return rec;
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

/// The wallet's payment to its own staking address for a join, signed and
/// finalized but not sent (the regtest tools' contexts, which have no review between
/// planning and signing). A join signs its payment and its record before sending either.
async function signAuthorization(controller, atoms) {
  const pset = await withWollet(async () => buildPayment(controller, atoms).toString());
  const signed = await signPset(pset);
  return withWollet(async () => {
    const tx = getWollet().finalize(new lwk.Pset(signed)).extractTx();
    let fee = null;
    try { fee = BigInt(tx.fee(getNetwork().policyAsset())); } catch {}
    return { hex: tx.toString(), txid: tx.txid().toString(), fee };
  });
}

/// The payment to the staking address a join spends, planned unsigned at the rate in
/// force for the join's review: its fee is read from the build and its coins are
/// named, so Confirm signs exactly this (`signPlannedAuthorization`) or nothing. The
/// kit may choose any coin it can sign, those at the staking address included.
// The wallet's coins on the chain as a join reads them: { txid, vout, asset, explicit, height, atoms }.
function joinCoins() {
  const out = [];
  for (const u of spendableCoins()) {
    try {
      const x = u.unblinded(), o = u.outpoint();
      out.push({ txid: o.txid().toString(), vout: o.vout(), asset: x.asset().toString(),
                 explicit: !x.isExplicit || x.isExplicit(), height: u.height() ?? null, atoms: BigInt(x.value()) });
    } catch {}
  }
  return out;
}
// A join's payment: from the coins it may spend (stake-records.js paymentCoins: confirmed, explicit
// coins of the Sequence token, largest first), the fewest the kit can build it from. The kit spends
// every coin it is handed, so it is handed no other; with every input explicit its change comes
// back explicit, and no other asset moves.
// A join made again from a family's coins (the rule's R3) names `must`: those coins are handed to
// the kit first and alone, and only if they cannot build it are other coins added, one at a time.
function buildPayment(controller, atoms, must = null) {
  const key = (c) => c.txid + ':' + Number(c.vout);
  const held = new Map(joinCoins().map((c) => [key(c), c.atoms]));
  const first = (must || []).map((c) => ({ txid: c.txid, vout: Number(c.vout), atoms: held.get(key(c)) ?? 0n }));
  const firstKeys = new Set(first.map(key));
  const coins = [...first, ...stakeRecords.paymentCoins(joinCoins(), getPolicyHex()).filter((c) => !firstKeys.has(key(c)))];
  let last = null;
  // With no such coin, one build with none says what the payment needs.
  for (let k = first.length ? first.length : coins.length ? 1 : 0; k <= coins.length; k++) {
    const pick = coins.slice(0, k).map((c) => new lwk.OutPoint(c.txid + ':' + c.vout));
    try { return getNetwork().txBuilder().setWalletUtxos(pick).addRecordAuthorization(controller, atoms).feeRate(stakingFeeRate()).finish(getWollet()); }
    catch (e) { last = e; if (!/insufficient funds/i.test(String((e && e.message) || e))) throw e; }
  }
  // What the join needs in all, from the kit's own figure (stake-records.js joinShortError): no fixed
  // margin decides whether a join can be made.
  throw stakeRecords.joinShortError(last, coins.reduce((t, c) => t + c.atoms, 0n));
}
// With `must` and `free` (a join made again, stake-records.js planJoin): the family's coins first and
// alone, planned from a view where the family's own transactions are out of the replay of the
// wallet's own sends, for this build alone (engine.withOwnTxsFreed).
async function planAuthorization(controller, atoms, { must = null, free = null } = {}) {
  return withWollet(() => withOwnTxsFreed(free, async () => {
    const pset = buildPayment(controller, atoms, must);
    const policy = getPolicyHex();
    let fee = 0n;
    for (const o of pset.outputs()) {
      try { if (o.scriptPubkey().bytes().length === 0 && o.asset() && o.asset().toString() === policy) fee += BigInt(o.amount()); } catch {}
    }
    const inputs = pset.inputs().map((i) => ({ txid: i.previousTxid().toString(), vout: Number(i.previousVout()) }));
    return { atoms, fee, inputs, pset: pset.toString(), must: must || [], free: free || [] };
  }));
}
/// On Confirm: the planned payment signed as it was shown, while its coins are still
/// this wallet's and unspent (the kit's spendable coins: the kit signs them, those at
/// the staking address included); otherwise the review is out of date and nothing is signed.
async function signPlannedAuthorization(plan) {
  return signPlannedPayment(plan.pset, plan.inputs, plan.free || [],
    () => { const e = new Error(stakeRecords.STEP_CHANGED); e.code = 'step-changed'; e.why = 'coin'; return e; });
}

// ---- where this wallet stands with pools: one rule ----------------------------
//
// Nothing about a pool step is kept to be signed or sent later: a step is signed once, on its
// Confirm, and sent in that action. Before it is sent the shared module writes a note of it,
// whole, read from the signed bytes (the rule's R1); a note is kept until a block ends it (R2),
// and notes whose transactions spend one coin are one family. While a join's family is live, a
// join is made again only from the family's coins, so at most one record of it can ever be in a
// block (R3). Where the wallet stands is read from the chain, the mempool and the notes each time
// (`stakeRecords.stakingState`): one of R4's ten rows, the first that fits.

/// The height from which this network's nodes require the statement a record carries and drop a
/// record at its expiry: the node's `consensus.pos_stake_auth_height` for the testnet in its
/// src/chainparams.cpp, null while that is off. Nothing else in the extension carries it. Where it
/// binds and a join's last block has passed, the card says the join was not included in time.
export const STATEMENT_RULE_HEIGHTS = Object.freeze({ testnet: 265_500 });
let ruleHeightOverride;   // the regtest tools set the private chain's
export function setStatementRuleHeight(h) { ruleHeightOverride = h == null ? null : Number(h); }
function statementRuleHeight() {
  if (ruleHeightOverride !== undefined) return ruleHeightOverride;
  return STATEMENT_RULE_HEIGHTS.testnet;
}

/// Where this wallet stands with pools now (`stakeRecords.stakingState`, the rule's R4), with the
/// board's signers and this device's as hints, as the popup shows it: `row` 1 to 10, the first that
/// fits, and `state` ('unknown', 'leaving', 'waiting', 'in-pool', 'rejoin', 'none'); `record` the
/// membership in force; `waiting` a move, leave or join of this key in the mempool, or (row 3) a
/// move or leave noted and shown nowhere; `family` (rows 6 to 9) the live join family a join is made
/// again from, with its pool; `answer` the sentence a send's answer added, until a reading at a later
/// block. With `notices`, the card's reading takes what is said once (`takeNotice`: 'used',
/// 'earlier') and the once-sentences withdrawn since (`takeWithdrawn`), whichever reading withdrew
/// them, the module's own inside a send included. Amounts as strings.
export async function stakingStateNow(board = undefined, { notices: takeNotices = false } = {}) {
  if (!supported()) return { state: 'unknown', row: 1, notices: [], withdrawn: [] };
  const gen = walletGen;
  const pub = currentStakerKey();
  if (board === undefined) board = await fetchPools().catch(() => null);
  const groups = await probeGroups(board);
  const ctx = { ...stakeCtx(pub), hints: () => groups };
  claimLegacyNotice(ctx);
  await migrateOldNotes(ctx);
  const s = await stakeRecords.stakingState(ctx);
  const sameSession = walletGen === gen && pub && currentStakerKey() === pub;
  let notices = [], withdrawn = [];
  if (sameSession) {
    if (takeNotices) {
      try { notices = (stakeRecords.takeNotice(ctx) || []).map((n) => ({ kind: n.kind, txid: n.txid ?? null })); } catch { notices = []; }
      try { withdrawn = stakeRecords.takeWithdrawn(ctx) || []; } catch { withdrawn = []; }
    }
    if (s.row !== 1) {
      lastInForce = s.record ? { pub, txid: s.record.txid, vout: Number(s.record.vout) } : null;
    }
  }
  const rec = s.record ? { txid: s.record.txid, vout: Number(s.record.vout), signer: s.record.signer,
    atoms: String(s.record.atoms), confirmed: !!s.record.confirmed } : null;
  const w = s.waiting ? { txid: s.waiting.txid ?? null, signer: s.waiting.signer || null, kind: s.waiting.kind || 'join',
    atoms: s.waiting.atoms != null ? String(s.waiting.atoms) : null, unseen: !!s.waiting.unseen } : null;
  const family = s.family ? { id: s.family.id, row: s.family.row, signer: s.family.signer || null } : null;
  return { state: s.state, row: s.row ?? 1, record: rec, waiting: w, family, answer: s.answer || null,
           unsaved: !!s.unsaved, tip: s.tip ?? null, notices, withdrawn };
}
// The membership last read in force: what a leave spends (engine stakeTxIds, stake-records.js
// recordTxids) and the fallback hint for findDelegation (`knownRecord`), scoped to its staking key.
let lastInForce = null;
// Incremented on every lock, wallet removal, or staking-key switch (`dropAllReviews`), so an
// in-flight lookup that started in an earlier session never updates `lastInForce`, consumes
// one-time notices, or writes `ext.staked` even across an A -> B -> A switch.
let walletGen = 0;
setKnownRecords(() => {
  const pub = currentStakerKey();
  const r = validKnownRecord(lastInForce && pub && lastInForce.pub === pub ? lastInForce : null);
  return r ? [r] : [];
});
// The transactions live notes name stay in the list of the wallet's own sends while the explorer
// does not show them: a node may still mine them (engine.checkOwnSends).
setKeptTxids(() => { try { return stakeRecords.liveNoteTxids(stakeCtx()); } catch { return []; } });
// For the regtest suite: the coins a join's payment may spend, as this wallet reads them.
export const __test__ = { paymentChoices: async () => stakeRecords.paymentCoins(joinCoins(), getPolicyHex()).map((c) => c.txid + ':' + c.vout) };
/// Whether a pool step may be offered in the row read by `stakingStateNow` (the rule's R4): a join in
/// no pool (row 10) and wherever a join can be made again (rows 6 to 9); a move or a leave in a pool
/// (row 4) and beside a move or leave the network has not shown (row 3). Taking a stake back and
/// returning it are offered in every row.
export const JOIN_ROWS = Object.freeze([6, 7, 8, 9, 10]);
export const SPEND_ROWS = Object.freeze([3, 4]);
export function poolStepAllowed(st, step) {
  const r = (st || {}).row;
  if (step === 'join') return JOIN_ROWS.includes(r);
  if (step === 'move' || step === 'leave') return SPEND_ROWS.includes(r);
  return true;
}

// Notes written under the earlier rules are migrated (or dropped) before every reading, by the
// rule in src/stake-store.js (migrateOldNotes), from the wallet's own transactions and the explorer.
// `walletTxList` is passed lazily so wallet transactions are not read unless an old note exists.
const oldNotesPending = new Map();
async function migrateOldNotes(ctx) {
  const pub = ctx.stakerPublicKey();
  if (!pub) return;
  let pending = oldNotesPending.get(pub);
  if (!pending) {
    pending = migrateNotes(ctx, walletTxList).finally(() => {
      if (oldNotesPending.get(pub) === pending) oldNotesPending.delete(pub);
    });
    oldNotesPending.set(pub, pending);
  }
  await pending.catch((e) => { if (e instanceof TypeError) throw e; });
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
import { REVIEW_GONE, REVIEW_MISMATCH, WALLET_LOCKED, WALLET_LOCKED_READ, explorerWords } from './stake-texts.js';
import { STAKE_WORDS } from '../vendor/stake-words.js';
export { REVIEW_GONE, REVIEW_MISMATCH, WALLET_LOCKED, WALLET_LOCKED_READ };
function takeReview(map, id, shown, keys) {
  const r = map.get(id);
  if (!r || Date.now() - r.at > REVIEW_MS) { map.delete(id); throw new Error(REVIEW_GONE); }
  let pub = null; try { pub = getSigner().stakerPublicKey(); } catch {}
  if (!pub || !getMnemonic()) throw new Error(WALLET_LOCKED);
  if (r.pub !== pub || !shown || keys.some((k) => String(shown[k] ?? '') !== String(r.shown[k] ?? ''))) throw new Error(REVIEW_MISMATCH);
  map.delete(id);
  return r;
}
/// Every review and cached membership is dropped: the wallet locked or switched.
export function dropAllReviews() { walletGen++; recordReviews.clear(); reviews.clear(); lastInForce = null; }
setWalletChangeHook(dropAllReviews);

// The network's refusal of a stake's take-back or return, in plain words; anything else as it was.
function plainRefusal(e) {
  const w = stakeRecords.refusalWords(e);
  if (!w) return e;
  const p = new Error(w); p.code = 'refused'; p.cause = e; return p;
}
// A failed pool step's send in the module's words: its errors carry their sentence (codes 'refused', with R4's
// or R5's sentence, 'note-failed', 'signed-differs', 'not-family', 'not-now'); one with no answer
// at all ('no-answer') says this wallet cannot tell yet whether the step went out. Only the message
// crosses to the popup, so the code is kept on it as well.
function stepWords(e) {
  if (e && e.code === 'no-answer') { const n = new Error(STAKE_WORDS.noAnswer); n.code = 'no-answer'; n.cause = e; return n; }
  return e;
}

/// What a join takes from the wallet's coins now: the membership's amount and the
/// record's fee, and the payment's fee as its unsigned build prices it; nothing more
/// when a coin at the staking address can fund the record (it is the wallet's already).
/// For default mode's check that it is not vesting tSEQ.
export async function joinCostAtoms() {
  await freshRates(0);
  // Read from the wallet as a scan begun now finds it, as the join's own review reads it: a coin of
  // the wallet's own send mined since the last scan is confirmed only once a scan has seen the block.
  await syncFresh();
  const ctx = stakeCtx();
  if (await stakeRecords.keyCoinFor(ctx).catch(() => null)) return 0n;
  const atoms = stakeRecords.joinRecordAtoms(ctx) + stakeRecords.feeFor(ctx, 'create');
  // What the payment's coins cannot build yet is said by the review (joinCoinsShort); the cost is
  // then the record and both fees at the shared size.
  try { return atoms + BigInt((await planAuthorization(ctx.stakerPublicKey(), atoms)).fee); }
  catch { return atoms + stakeRecords.feeFor(ctx, 'create'); }
}

/// The review of a join, planned without signing, only where a fresh reading allows one (the
/// rule's R4): in no pool (row 10), where a coin at the staking address funds the record when one
/// fits (`keyCoinFor`: the smallest that does, never more than twice a join's amount), chosen after
/// a scan begun now, else the payment to the staking address, built unsigned; or again from a live
/// join family (rows 6 to 9, R3), from the family's own coins (`planJoin` with the family). A join
/// again is planned and signed from the coins as the explorer and the notes give them, never from
/// this wallet's replay of its own sends, which shows them spent by the family's own transactions:
/// those leave the replay for that build and its signing alone, and are put back at once
/// (planAuthorization, signPlannedAuthorization: engine.withOwnTxsFreed). A transaction a live note
/// names otherwise stays in the replay: a node may still hold it. Answers `{ id, kind, signer, kept, fee, coin, recordAtoms, createFee,
/// paymentFee, fromKey, again }`, amounts as strings; `kind`, `signer`, `kept`, `fee` and `coin` are
/// what a confirm names.
export async function prepareJoinReview(signerPubkey, { remember = true } = {}) {
  requireSupport();
  await freshRates(0);
  const ctx0 = stakeCtx();
  const target = checkSigner(signerPubkey);
  if (target === ctx0.stakerPublicKey()) {
    throw new Error('that is this wallet\'s own staking key; delegating to yourself is what already happens with no pool at all');
  }
  const groups = await probeGroups(await fetchPools().catch(() => null));
  const ctx = { ...ctx0, hints: () => groups };
  await migrateOldNotes(ctx);
  const now = await stakeRecords.stakingState(ctx);
  if (now.row === 1) { const e = new Error(STAKE_WORDS.couldNotRead); e.code = 'not-now'; throw e; }
  if (!poolStepAllowed(now, 'join')) { const e = new Error(stakeRecords.STEP_WAITS); e.code = 'not-now'; throw e; }
  const family = now.row >= 6 && now.row <= 9 ? now.family : null;
  const families = family ? now.families : undefined;
  if (remember) await rememberSigner(target);
  // The coin is chosen from the wallet as a scan begun now finds it: a coin just paid
  // to the staking address is the wallet's only once a scan has seen it.
  // Both must answer: a scan or a coin read that fails stops the review, never pays again.
  let keyCoin = null;
  try { await syncFresh(); if (!family) keyCoin = await stakeRecords.keyCoinFor(ctx); }
  catch { const e = new Error(STAKE_WORDS.coinsNotRead); e.code = 'not-now'; throw e; }
  // The record and its two fees are paid in tSEQ from confirmed, explicit coins only
  // (stake-records.js paymentCoins), added one at a time until the kit builds the payment: that, and
  // no fixed margin, decides whether a join can be made. When it cannot, the kit's figure of what is
  // missing says what the join needs, and the review says where the rest is: not in a block yet, in
  // confidential coins, or not held at all (with the figure that is short). Nothing is opened.
  let plan;
  try { plan = await stakeRecords.planJoin(ctx, target, { keyCoin, family, families }); }
  catch (e) {
    if (!e || e.code !== 'join-short' || e.need == null) throw e;
    const where = stakeRecords.joinCoinsShort(joinCoins(), getPolicyHex(), e.need);
    const held = joinCoins().filter((c) => c.asset === getPolicyHex()).reduce((t, c) => t + c.atoms, 0n);
    const words = where === 'arriving' ? STAKE_WORDS.joinCoinsArriving
      : where === 'confidential' ? STAKE_WORDS.joinCoinsConfidential
      : STAKE_WORDS.joinShort(fmtAtoms(e.need > held ? e.need - held : 0n, 8));
    const n = new Error(words); n.code = 'not-now'; n.cause = e; throw n;
  }
  const paymentFee = plan.payment && plan.payment.fee != null ? BigInt(plan.payment.fee) : 0n;
  const coin = plan.keyCoin ? `${plan.keyCoin.txid}:${plan.keyCoin.vout}`
    : (plan.payment.inputs || []).map((i) => `${i.txid}:${i.vout}`).join(',');
  const shown = { kind: 'join', signer: plan.signer, kept: String(plan.recordAtoms), fee: String(plan.createFee + paymentFee), coin };
  const id = newReviewId();
  recordReviews.set(id, { kind: 'join', plan, hints: groups, shown, pub: ctx.stakerPublicKey(), at: Date.now() });
  return { id, ...shown, recordAtoms: String(plan.recordAtoms), createFee: String(plan.createFee),
           paymentFee: plan.payment ? String(paymentFee) : null, fromKey: !!plan.keyCoin, again: !!family };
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
export async function prepareSpendReview(rotateTo, { remember = true } = {}) {
  await freshRates(0);
  let board = null;
  try { board = await fetchPools(); } catch {}
  const groups = await probeGroups(board);
  const ctx = { ...stakeCtx(), hints: () => groups };
  // Only in a pool (row 4) or beside a move or leave the network has not shown (row 3), on a fresh
  // reading.
  await migrateOldNotes(ctx);
  const now = await stakeRecords.stakingState(ctx);
  if (now.row === 1) { const e = new Error(STAKE_WORDS.couldNotRead); e.code = 'not-now'; throw e; }
  if (!poolStepAllowed(now, 'leave')) { const e = new Error(stakeRecords.STEP_WAITS); e.code = 'not-now'; throw e; }
  const record = now.record;
  const target = rotateTo ? checkSigner(rotateTo) : null;
  await spendGuard(record, target);
  if (target && remember) await rememberSigner(target);
  const plan = target ? stakeRecords.planMove(ctx, asDeleg(record), target) : stakeRecords.planLeave(ctx, asDeleg(record));
  const shown = { kind: plan.kind, signer: target || record.signer, record: `${record.txid}:${record.vout}`, fee: String(plan.fee) };
  const id = newReviewId();
  recordReviews.set(id, { kind: plan.kind, plan, shown, pub: ctx.stakerPublicKey(), at: Date.now() });
  // Leaving while a join of this wallet still waits for the network: that join
  // then puts the wallet in its pool, and the review says so. Read on a
  // best-effort basis so an unavailable history page or 50+ unconfirmed
  // transactions never block leaving a verified membership, while disclosing
  // honestly when it could not be checked.
  let waiting = [];
  let waitingUnchecked = false;
  if (!target) {
    try { waiting = (await stakeRecords.waitingRecords(ctx, { except: record.txid })).map((w) => w.signer); }
    catch { waitingUnchecked = true; }
  }
  return { id, ...shown, from: record.signer, waiting, waitingUnchecked,
           [target ? 'keeps' : 'back']: String(target ? plan.kept : plan.back) };
}

export function dropRecordReview(id) { recordReviews.delete(id); }

/// A review confirmed: the rates read again, the step signed and checked against
/// its plan, then sent in this action (`sendJoin`, `sendMove`, `sendLeave`: only while
/// a fresh reading still allows it, else STEP_WAITS and nothing is sent; each writes
/// its note first, read from the signed bytes, or sends nothing). A join signs its
/// payment and its record before sending either. The module's sentence for what went
/// wrong is said as it is (a refusal, R5's earlier step held, a note that could not be
/// kept, signed bytes that differ, a join that would not spend its family's coins);
/// no answer at all says that this wallet cannot tell yet. Nothing is kept to be sent
/// later.
export async function confirmRecordReview(id, shown) {
  const r = takeReview(recordReviews, id, shown, ['kind', 'signer', ...shownKeys(recordReviews.get(id))]);
  await freshRates(0);
  if (r.kind === 'join') {
    const ctx = { ...stakeCtx(), hints: () => r.hints };
    const p = await stakeRecords.executeJoin(ctx, r.plan);
    let createTxid;
    try { ({ createTxid } = await stakeRecords.sendJoin(ctx, p)); }
    catch (e) { throw stepWords(e); }
    await rememberSigner(r.plan.signer);
    await forgetStakedSum();
    return { kind: 'join', txid: createTxid, authorizationTxid: p.authTxid, recordAtoms: String(p.recordAtoms),
             feeAtoms: String(p.createFee), vsize: p.createVsize, expiry: p.expiry, keyCoin: !!p.keyCoin };
  }
  let board = null;
  try { board = await fetchPools(); } catch {}
  const groups = await probeGroups(board);
  const ctx = { ...stakeCtx(), hints: () => groups };
  const record = await stakeRecords.findDelegation(ctx, { strict: true });
  await spendGuard(record, r.kind === 'move' ? r.plan.target : null);
  const built = r.kind === 'move'
    ? await stakeRecords.executeMove(ctx, r.plan, asDeleg(record))
    : await stakeRecords.executeLeave(ctx, r.plan, asDeleg(record), reclaimAddress());
  let txid;
  try {
    txid = r.kind === 'move' ? await stakeRecords.sendMove(ctx, built, r.plan) : await stakeRecords.sendLeave(ctx, built, r.plan);
  } catch (e) { throw stepWords(e); }
  if (r.kind === 'move' && r.plan.target) await rememberSigner(r.plan.target);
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
/// probed give it the board's signers as hints. The notes it keeps (the last record
/// sent, what the popup says once) are kept per staking key: the extension's
/// storage outlives a removed wallet and holds several.
export function stakeCtx(pub = currentStakerKey()) {
  const store = keyedStore(globalThis.localStorage, pub);
  const policy = getPolicyHex();
  const sKey = pub ? stakesKey(pub) : null;
  return {
    lwk,
    network: getNetwork(),
    mnemonic: () => { const m = getMnemonic(); if (!m) throw new Error('the wallet is locked'); return m; },
    stakerPublicKey: () => pub,
    stakerScript: () => (pub ? stakerScript(pub) : null),
    esplora: (p) => fetch(ESPLORA + p, { cache: 'no-store' }),
    delegation: (controller) => fetch(stakeRecords.explorerOrigin(ESPLORA) + '/delegation/' + controller, { cache: 'no-store' }),
    knownRecord: () => validKnownRecord(lastInForce && pub && lastInForce.pub === pub ? lastInForce : null),
    // Every staking transaction is applied to the wallet's view as it is sent (and kept for the
    // replay of the wallet's own sends until a scan returns it), as any payment of the wallet's is:
    // the coin a record spends is spent in the wallet's view from the moment it is sent. A join made
    // again takes its family's transactions out of that replay first (prepareJoinReview).
    // A refusal reaches the module in the explorer's own words (explorerWords), as it reads them.
    broadcast: async (hex) => {
      try { return (await broadcastOwnHex(hex)).txid; }
      catch (e) {
        const words = explorerWords((e && e.message) || e);
        if (words === String((e && e.message) || e)) throw e;
        const n = new Error(words); n.cause = e; throw n;
      }
    },
    // The wallet's own transactions.
    walletTxs: walletTxList,
    // R7: whether a payment not in a block spends only this wallet's coins, down to a block
    // (engine.ownUnconfirmed, the rule Max counts own change by): another device's join, never a
    // stranger's payment to the staking address. One the wallet has not read yet is judged after a
    // scan, never taken for anyone else's; still unread, null ("cannot tell yet"): the reading then
    // concludes nothing.
    spendsOnlyOwn: async (txid) => {
      const id = String(txid);
      const judge = () => { try { return walletTxList().some((t) => t.txid === id) ? ownUnconfirmed()(id) : null; } catch { return null; } };
      let own = judge();
      if (own == null) { try { await syncFresh(); } catch {} own = judge(); }
      return own;
    },
    signAuthorization, planAuthorization, signPlannedAuthorization,
    // The coins at the staking address that can fund a record, from the wallet itself
    // (built with the staking key): the Sequence token, explicit, spendable now. Which of them a
    // join takes is the shared module's (keyCoinFor: confirmed only). A read that fails throws:
    // it is never "no coin there", which would pay again.
    keyCoins: async () => {
      const coins = await withWollet(async () => getWollet().stakingKeyCoins() || []);
      return coins.filter((c) => c.asset === policy && !c.confidential && c.spendable)
        .map((c) => ({ txid: c.txid, vout: Number(c.vout), atoms: BigInt(c.value), confirmed: c.height != null }));
    },
    tipHeight,
    recordsV2Height: RECORDS_V2_HEIGHT ?? undefined,
    // From where this network's nodes require a record's statement and drop a record at its
    // expiry (rows 6 and 9: a join not included in time).
    statementRuleHeight: statementRuleHeight(),
    // tSEQ's rate on the node, read when a transaction is priced, and the node's minimum at it.
    get ratesRead() { return RATES.read; },
    // A rate is needed to build a step, not to read a state: unknown reads as undefined here
    // (no step is built before this session's first read: ratesRead).
    get feeRate() { try { return stakingFeeRate(); } catch { return undefined; } },
    get policyRate() { try { return stakingPolicyRate(); } catch { return undefined; } },
    hints: () => [[], []],
    anchorHeightOf: anchorOf,
    spendAnchorHeight: async () => {
      const r = await fetch(ESPLORA + '/blocks/tip/hash', { cache: 'no-store' });
      if (!r.ok) return null;
      return anchorOf((await r.text()).trim());
    },
    unbondDepth: UNBOND_ANCHOR_DEPTH,
    store,
    stakesKey: sKey,
  };
}

function readStakes(ctx) {
  const key = ctx.stakesKey;
  if (!key) return [];
  try { return JSON.parse(ctx.store.getItem(key) || '[]'); } catch { return []; }
}

const STAKED_KEY = 'ext.staked';   // { [stakerKey]: { at, atoms, stakes, delegation, waiting } }

/// Every stake of this wallet's key, under either lock, with where it stands:
/// the chain's stakes this wallet has not seen are added first (a restore, or a
/// stake bonded from the same phrase in another wallet), a stake claimed back is
/// dropped, and the sum still the holder's is kept for the balance
/// (`stakedSum`). Amounts are strings.
export async function listStakes() {
  if (!stakeRecords.unbondingSupported(lwk)) return { supported: false, stakes: [] };
  const pub = currentStakerKey();
  if (!pub) return { supported: true, stakes: [], tip: 0, counting: '0' };
  const key = stakesKey(pub);
  const ctx = stakeCtx(pub);
  try {
    const found = [];
    for (const csv of stakeRecords.STAKE_CSVS) found.push(...await stakeRecords.findStakes(ctx, csv));
    const cur = readStakes(ctx);
    const have = new Set(cur.map((s) => s.txid));
    const add = found.filter((f) => !have.has(f.txid));
    if (add.length) ctx.store.setItem(key, JSON.stringify([...cur, ...add]));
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
  if (claimed.size) ctx.store.setItem(key, JSON.stringify(readStakes(ctx).filter((s) => !claimed.has(s.txid))));
  // What a join lends a pool: every stake of the key still counting (idle-stake.js
  // countingAtoms), for the pools' shares with this stake in them (shareWith).
  const counting = out.filter((x) => x.state === 'bonded' || x.state === 'unbondable').reduce((n, x) => n + BigInt(x.held), 0n);
  return { supported: true, stakes: out, tip, counting: counting.toString() };
}

/// The Sequence token this wallet holds beside its balance: each stake still the
/// holder's, the membership in force, and a record of this key waiting for the
/// network (its coin left the balance when the record spent it). Coins at the
/// staking address are the wallet's own and in its balance already. Read from the
/// chain when what was last read is older than `maxAgeMs`; with Infinity, never
/// (null when nothing was read yet). A reading that does not answer is never taken
/// for "nothing": what was read before stands, or nothing is said.
export async function stakedSum({ maxAgeMs = 5 * 60_000, board = undefined } = {}) {
  const gen = walletGen;
  const pub = currentStakerKey();
  if (!pub) return null;
  const all = (await stGet('local', STAKED_KEY)) || {};
  const last = all[pub];
  if (last && Date.now() - last.at < maxAgeMs) return last;
  if (maxAgeMs === Infinity) return null;   // only what was read before, and nothing was
  let stakes = 0n, delegation = 0n, waiting = 0n;
  try {
    const l = await listStakes();
    // The explorer did not answer: what was read before stands.
    if (!l.tip) return last || null;
    for (const s of l.stakes) stakes += BigInt(s.held);
  } catch { return last || null; }
  const st = await stakingStateNow(board);
  if (walletGen !== gen || currentStakerKey() !== pub) return last || null;
  // A failed read keeps the last reading for the figures, ten minutes at most (KEPT_READING_MS):
  // past that, what it held may have been left or dropped elsewhere, and counting it could count the
  // same value twice. The pool card says the time it was read at.
  if (st.state === 'unknown') {
    // The stakes read now still count; only the pool part (membership, waiting record) is the last
    // reading's, for ten minutes at most. Not kept as a reading of its own.
    const k = keptReading(last);
    const del = k ? BigInt(k.delegation || '0') : 0n, wt = k ? BigInt(k.waiting || '0') : 0n;
    return { at: Date.now(), atoms: (stakes + del + wt).toString(), stakes: stakes.toString(),
             delegation: del.toString(), waiting: wt.toString(), poolUnread: true };
  }
  // While it is being left, what it returns is in the balance already: not counted twice.
  if (st.record && st.state === 'in-pool') delegation = BigInt(st.record.atoms);
  if (st.waiting && st.waiting.atoms != null && !st.waiting.unseen) waiting = BigInt(st.waiting.atoms);
  const v = { at: Date.now(), atoms: (stakes + delegation + waiting).toString(), stakes: stakes.toString(),
              delegation: delegation.toString(), waiting: waiting.toString() };
  all[pub] = v;
  await stSet('local', STAKED_KEY, all);
  return v;
}
export const KEPT_READING_MS = 10 * 60_000;
function keptReading(last) { return last && last.at && Date.now() - last.at <= KEPT_READING_MS ? last : null; }
/// The last reading kept for the figures while the state cannot be read ({ at } or null): said only
/// when it counts something of a pool (a membership not being left, or a record waiting); a wallet
/// in no pool keeps nothing to speak of.
export async function keptReadingNow() {
  let pub; try { pub = getSigner().stakerPublicKey(); } catch { return null; }
  const all = (await stGet('local', STAKED_KEY)) || {};
  const k = keptReading(all[pub]);
  const counted = k && (BigInt(k.delegation || '0') > 0n || BigInt(k.waiting || '0') > 0n);
  return counted ? { at: k.at } : null;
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

const askedOf = (ctx) => {
  const pub = ctx.stakerPublicKey();
  if (!pub) return null;
  try { return JSON.parse(ctx.store.getItem(idleStake.askedKey(pub)) || 'null'); } catch { return null; }
};

/// The stakes kept, and their states read now ({ supported, stakes, states,
/// complete, tip }): complete only when every stake was read.
async function readStakeStates() {
  const l = await listStakes();
  const states = new Map(l.stakes.map((x) => [x.txid, x]));
  const complete = !!l.tip && l.stakes.every((x) => x.state !== 'unread');
  return { ...l, states, complete };
}

/// The board, fetched now, and where this wallet stands with pools read on it
/// (`stakingState`, with the board's signers as hints): a lookup that does not
/// answer reads as 'unknown', never as "not in a pool".
async function readPoolState() {
  const board = await fetchPools();
  return { board, st: await stakingStateNow(board) };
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
  const r = await readStakeStates();
  if (!r.complete) { console.warn('[staking] the idle question waits: not every stake was read'); return null; }
  if (!idleStake.shouldAsk(idleStake.idleStakes({ stakes: r.stakes, states: r.states, delegation: null, joinInFlight: false }), askedOf(ctx))) return null;
  // Asked only when a fresh reading says no record of this key is mined or waiting.
  let board, st;
  try { ({ board, st } = await readPoolState()); }
  catch (e) { console.warn('[staking] the idle question waits: the pool board could not be read:', (e && e.message) ?? e); return null; }
  if (st.state !== 'none') { if (st.state === 'unknown') console.warn('[staking] the idle question waits: the membership could not be read'); return null; }
  const idle = idleStake.toAsk(idleStake.idleStakes({ stakes: r.stakes, states: r.states, delegation: null, joinInFlight: false }), askedOf(ctx));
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

/// Where this wallet stands with pools, read now: the question's Join reads it
/// again when pressed. Answers { state } ('none' is the only one Join goes on in).
export async function delegationNow() {
  const { st } = await readPoolState();
  return { state: st.state, delegated: st.state !== 'none' };
}

/// Set or clear the reminder of stakes set to be taken back (`withdraw`).
export function setStakeFlag(txids, withdraw) {
  const ctx = stakeCtx();
  const key = ctx.stakesKey;
  if (!key) return { ok: false };
  const ids = new Set(txids);
  ctx.store.setItem(key, JSON.stringify(readStakes(ctx).map((s) => {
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
  const pub = ctx.stakerPublicKey();
  if (!pub) return { ok: false };
  ctx.store.setItem(idleStake.askedKey(pub), JSON.stringify(idleStake.recordAnswer(askedOf(ctx), txids, answer)));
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
  let st;
  try { ({ st } = await readPoolState()); } catch { return []; }
  if (st.state === 'unknown') return [];
  const delegation = st.state === 'in-pool' || st.state === 'leaving' ? st.record : null;
  const { due, drop } = idleStake.withdrawDue({ stakes: readStakes(ctx), states: r.states, delegation });
  if (drop.length) setStakeFlag(drop, false);
  // With the amount each notice names: the stake, or what its take-back left to return.
  return due.map((d) => ({ ...d, atoms: String((r.states.get(d.txid) || {}).held || '0') }));
}


