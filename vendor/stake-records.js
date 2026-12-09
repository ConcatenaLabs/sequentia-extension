// STAKE RECORDS: joining, moving and leaving a staking pool, and unbonding a
// stake, as the chain accepts them.
//
// Every one of these is a transaction over a bare script of the wallet's
// staking key (m/2/0, `Signer.stakerPublicKey()`): the delegation record, the
// staking output and the unbonding output. The wallet's PSET signer does not
// touch them; SWK builds and signs them (`buildDelegationCreateTx`,
// `buildDelegationSpendTx`, `buildUnbondTx`, `buildUnbondClaimTx`). Two rules
// of the chain shape everything here:
//
//  * A delegation record is created by a transaction that spends a coin of its
//    controller. The wallet first pays its own staking key's P2WPKH the
//    record's value and fee (`TxBuilder.addRecordAuthorization`), and the
//    record's transaction spends that coin. Both are broadcast together and
//    mined together. A record paid for by ordinary wallet coins is refused.
//  * A spend of a stake record is signed for the block it will enter, which
//    the chain decides by height (`pos_records_v2_height` in the node's
//    chainparams). So every spend is built against the chain tip, and a spend
//    built without a tip is refused here rather than signed the wrong way.
//  * Every new record (a join's, and the new record of a move) carries a
//    statement signed by the staking key, in an output beside it: the chain
//    refuses a new record without one from its stake-authorization height.
//    SWK signs it for the network's genesis (the wallet checks that against
//    the genesis its explorer serves before signing) and for an expiry height,
//    `STATEMENT_BLOCKS` past the tip. Once the rule is active, every node drops
//    a record not mined by its expiry, with whatever was built on it, and the
//    coin it spent is free again; below that height a waiting record waits
//    like any transaction.
//
// A step is built and signed once, at Confirm, from what its review showed
// (plan*, then execute*), and sent in that same action (sendJoin, sendMove,
// sendLeave). Nothing is kept to be signed or sent later. Where the wallet
// stands is read from the chain and the mempool (stakingState); the one note it
// keeps is the id and expiry of the last record it sent (LAST_RECORD_KEY).
//
// Since the record's transaction spends the staking key's coin and not the
// wallet's, the wallet's own history never contains it. Records are found
// through the staking key's P2WPKH history, through the explorer's unspent
// outputs at the record script for every pool this device knows (hints, never
// the source of what is shown), and, for a record paid for by wallet coins
// before the chain required the staking key's coin, through the wallet's own
// history.
//
// Everything is injected, so the same code runs in the page and under Node
// against a regtest node (tooling/stake-records-regtest.mjs).
//
// ctx:
//   lwk                 the SWK wasm bindings
//   network             the lwk Network
//   mnemonic()          the seed; throws when the wallet has none
//   stakerPublicKey()   33-byte hex, m/2/0
//   stakerScript()      hex of the P2WPKH of that key
//   esplora(path)       GET on the explorer API, a fetch Response
//   broadcast(hex)      -> txid; throws with the node's reason on refusal
//   planAuthorization(pubkey, atoms) / signPlannedAuthorization(plan)
//                       the wallet's own payment of `atoms` of the Sequence
//                          token to the key's P2WPKH, built unsigned for the
//                          review, then signed on Confirm (or, without them,
//                          signAuthorization(pubkey, atoms), signed at once)
//   keyCoins()          optional: the wallet's own list of coins at the
//                          staking address, once the kit puts it in the wallet
//   ratesRead           false until this session has read the fee rates
//   tipHeight()         -> the chain tip, 0 when it cannot be read
//   statementBlocks     optional: how many blocks past the tip a statement
//                       stays valid (default STATEMENT_BLOCKS)
//   statementRuleHeight the height from which this network's nodes drop a
//                       waiting record at its statement's expiry (null: not
//                       known, and no time is promised)
//   recordsV2Height     the height record spends sign the second-generation way
//                       from (undefined: SWK's value for the network)
//   feeRate             atoms of the Sequence token per 1000 vbytes
//   walletTxs()         -> [{ txid, hex, height }] the wallet's own transactions
//   hints()             -> groups of pool signer keys worth probing for a
//                          record, tried in order: [[...], [...]]
//   anchorHeightOf(blockHash)  -> the Bitcoin height a Sequentia block anchors to, or null
//   spendAnchorHeight() -> the anchor a claim broadcast now is judged against:
//                          the Bitcoin anchor of the chain tip (the node's
//                          PosUnbondingFailsNextBlock), or null
//   unbondDepth         Bitcoin blocks an unbonding output waits before its claim
//   store               localStorage-alike
//   stakesKey           the store key of the wallet's bonded stakes
//   now()               optional clock

import { explorerScriptHash } from './explorer-script-hash.js';


// The record's own value. It has to clear the dust floor and then pay the fee
// each time it is re-pointed, so it is sized for a handful of moves rather than
// exactly one. It all comes back when the delegation is reclaimed.
export const RECORD_ATOMS = 100000n;   // 0.001 tSEQ

// Sizes of the transactions SWK builds (vbytes). Create, move and leave are the
// sizes measured at the testnet's heights (a record's creation 370, the larger of
// the two its signature gives; a re-point 413 where the statement's expiry takes
// three bytes; a reclaim 235). Every threshold decided before a transaction is
// built is priced from them: what a join puts in, the least a membership keeps
// (one move), the least coin a join can be finished from. Every Sequentia wallet
// prices these thresholds from the same three sizes, so a phrase's membership
// moves, leaves or finishes alike in each. They are also the first estimate of
// a fee: a review shows the fee at this size, the most a step is built at, and
// Confirm pays it, or (a leave, a take-back, a return) the fee for the size
// built (feeAtMostShown).
export const VBYTES = Object.freeze({ create: 370, move: 413, leave: 235, unbond: 270, claim: 250 });

// A statement is valid for this many blocks past the tip it was made at, the
// node wallet's own default (-posauthexpiry).
export const STATEMENT_BLOCKS = 144;

// What a record must hold, the node wallet's rule (MinDelegationRecordAmount and
// DefaultDelegationRecordAmount in src/wallet/rpc/spend.cpp): every move pays
// its fee out of the record, so after any join or move the record holds at
// least the floor for its output plus the fee of one move at the rate in force,
// and can always pay for its next step. Leaving costs less than moving, so a
// record that can no longer move can always leave. A join puts in that floor
// plus eleven moves' fees, or RECORD_ATOMS, whichever is more. The floor is the
// kit's for a record output, above the node's dust threshold for it.
export const RECORD_DUST = 1000n;
export const JOIN_MOVE_FEES = 11n;
export const moveFee = (ctx) => feeFor(ctx, 'move');
export const minRecordAtoms = (ctx) => RECORD_DUST + moveFee(ctx);
export function joinRecordAtoms(ctx){
  const n = RECORD_DUST + JOIN_MOVE_FEES * moveFee(ctx);
  return n > RECORD_ATOMS ? n : RECORD_ATOMS;
}
// A move the record cannot afford, said in plain words with the way forward.
// Ambra's words: the record keeps enough for one more move, which also covers a leave.
export const MOVE_UNAFFORDABLE = 'Moving now would leave too little with this pool to pay for a move after it. '
  + 'Leave this pool, then join the other one.';

// Leaving pays the wallet's rate when the membership holds enough, otherwise
// what it holds above the floor of the coin that comes back, but never less than
// the network's minimum (floorFeeAtoms: the node's default relay rate, rounded
// as the node rounds it). When
// even that cannot be paid, nothing is signed, and it says so in Ambra's words.
export const FLOOR_RATE = 100;
// The node's minimum, as the node counts it: the reference fee for `vsize` at
// FLOOR_RATE, rounded up, then the tSEQ atoms worth it at tSEQ's published rate
// (`ctx.policyRate`, reference units per 1e8 atoms; 1:1 when not given),
// rounded up. The node values those atoms rounding down, so they are always
// worth the reference fee and never one reference atom short.
const SCALE = 100000000n;
// The least the coin a leave returns may hold: the kit's floor of 1,000 atoms,
// or the node's dust for it at tSEQ's price, whichever is more. The node's dust
// is its dust relay rate (100 reference per 1000 vB) on the output's size plus
// the input that would spend it (an explicit P2WPKH output: 66 + 67 bytes),
// rounded up, then the atoms worth it, rounded up.
const RETURN_DUST_VBYTES = 133;
export function returnFloorAtoms(ctx){
  const dust = floorFeeAtoms(ctx, RETURN_DUST_VBYTES);
  return dust > RECORD_DUST ? dust : RECORD_DUST;
}
export function floorFeeAtoms(ctx, vsize){
  const R = BigInt(Math.trunc(Number(ctx.policyRate ?? 100000000)));
  let ref = (BigInt(FLOOR_RATE) * BigInt(vsize) + 999n) / 1000n;
  if (ref < 1n) ref = 1n;
  return (ref * SCALE + R - 1n) / R;
}
export const LEAVE_UNAFFORDABLE = 'At today\u2019s network fees, leaving this pool costs more than the membership holds. '
  + 'Your stake is not affected and can still be taken back; the membership can be left once fees are lower.';

// ---------------------------------------------------------------- what every step keeps to

// No staking step is built before the page has read the network's fee rates in this
// session: rates kept from an earlier visit can be stale either way,
// and a step built on them is refused by the network or overpays. `ctx.ratesRead` is false until
// the page's first successful read this session.
export const RATES_NOT_READ = 'Today\u2019s network fees have not been read yet, so nothing was built. Nothing was done.';
function requireRates(ctx){
  if (ctx.ratesRead === false){ const e = new Error(RATES_NOT_READ); e.code = 'rates-not-read'; throw e; }
}
// A step runs exactly as its review showed it, or not at all: the coin it named, the amount it
// keeps with the pool, a fee no higher than the one shown. When that can no longer be done (the
// network's fee moved, or a coin it used is gone), nothing is sent and the page shows the review
// again with today's figures.
export const STEP_CHANGED = 'Something changed since this was shown: the network\u2019s fee, or a coin it uses. '
  + 'Nothing was sent. Here it is again with today\u2019s figures.';
function stepChanged(why){ const e = new Error(STEP_CHANGED); e.code = 'step-changed'; e.why = why; throw e; }

// The network's refusal of a step, in plain words: what happened to the coins, and what to do.
// The node's own words never reach the page.
export const REFUSED_FEE = 'The network did not take this step: its fee is less than the network asks for today. '
  + 'Nothing moved; your coins are where they were. Open the step again to see today\u2019s figures.';
export const REFUSED_OTHER = 'The network did not take this step. Nothing moved; your coins are where they were. '
  + 'Try again in a few minutes.';
const FEE_REFUSAL = /min relay fee not met|insufficient fee|rejecting replacement|not enough additional fees|\bdust\b|mempool min fee|insufficient priority/i;
const NODE_REFUSAL = /sendrawtransaction|RPC error|bad-txns|txn-mempool-conflict|missing-?inputs|missingorspent|non-final|non-BIP68-final|bad-delegation|bad-record|bad-unbond|too-long-mempool-chain|HTTP 400/i;
export function refusalWords(e){
  const m = String((e && e.message) || e || '');
  if (FEE_REFUSAL.test(m)) return REFUSED_FEE;
  if (NODE_REFUSAL.test(m)) return REFUSED_OTHER;
  return null;
}
const nodeRefused = (e) => refusalWords(e) != null;

// Settle the fee of a step built by `build(fee)` on the size actually built, never above `most`
// (what its review showed, or less): the wallet's rate on the built size, as the node counts
// that size (no margin), and never under the network's minimum on it. A fee that settles within
// two vbytes over the rate is taken, since a rebuilt signature can be a byte longer or shorter.
// When even `most` is under the minimum, the step has changed: nothing is sent; and when the
// minimum is more than the step can pay at all (`unaffordable(floor)` says so), it is refused.
async function feeAtMostShown(ctx, most, build, unaffordable = () => false){
  most = BigInt(most);
  let fee = most, ok = null;
  for (let attempt = 0; attempt < 3; attempt++){
    const built = await build(fee);
    const vsize = measuredVsize(ctx, built.rawHex);
    const floor = floorFeeAtoms(ctx, vsize);
    if (unaffordable(floor)) refuseUnaffordableLeave();
    if (floor > most) stepChanged('fee');
    let want = feeForSize(ctx, vsize);
    if (want < floor) want = floor;
    if (want > most) want = most;
    if (fee >= floor) ok = { ...built, feeAtoms: fee, vsize };
    if (fee >= want && fee - want <= feeForSize(ctx, 2)) return ok;
    fee = want;
  }
  if (ok) return ok;
  stepChanged('fee');
}
function refuseUnaffordableLeave(){ const e = new Error(LEAVE_UNAFFORDABLE); e.code = 'leave-unaffordable'; throw e; }

function refuseUnaffordableMove(){ const e = new Error(MOVE_UNAFFORDABLE); e.code = 'move-unaffordable'; throw e; }

const now = (ctx) => (ctx.now ? ctx.now() : Date.now());

export function feeFor(ctx, kind){
  return feeForSize(ctx, VBYTES[kind]);
}
export function feeForSize(ctx, vsize){
  const atoms = (BigInt(vsize) * BigInt(ctx.feeRate) + 999n) / 1000n;
  return atoms > 0n ? atoms : 1n;
}

// ---------------------------------------------------------------- sizes

// An Elements transaction read from its serialization (hex): its virtual size
// (weight = stripped size × 3 + total size, rounded up to vbytes, as the node
// counts it for an explicit transaction) and its outputs ({ script, value,
// asset }: value a BigInt and asset display hex when explicit, else null).
// SWK's Transaction has no size accessor, so the wallet reads the bytes itself.
export function parseTx(hex){
  const b = hexBytes(hex);
  let i = 0;
  const need = (n) => { if (i + n > b.length) throw new Error('transaction ends early'); };
  const skip = (n) => { need(n); i += n; };
  const varint = () => {
    need(1); const f = b[i++];
    if (f < 0xfd) return f;
    const n = f === 0xfd ? 2 : f === 0xfe ? 4 : 8;
    need(n); let v = 0;
    for (let k = n - 1; k >= 0; k--) v = v * 256 + b[i + k];
    i += n; return v;
  };
  const bytes = () => { const n = varint(); const at = i; skip(n); return b.subarray(at, at + n); };
  // A confidential value, asset or nonce: null unless explicit.
  const conf = (kind) => {
    need(1); const p = b[i];
    if (p === 0){ skip(1); return null; }
    if (p !== 1){ skip(33); return null; }
    const at = i + 1;
    skip(kind === 'value' ? 9 : 33);
    return b.subarray(at, i);
  };
  skip(4);                             // version
  need(1); const flags = b[i++];
  const nIn = varint();
  const inputs = [];
  for (let k = 0; k < nIn; k++){
    need(32); inputs.push({ txid: toHex(b.subarray(i, i + 32).slice().reverse()) }); skip(32); need(4);
    const n = (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
    i += 4;
    inputs[k].vout = n & 0x3fffffff;   // the issuance and pegin flags are not part of the index
    bytes(); skip(4);                  // scriptSig, sequence
    if (n !== 0xffffffff && (n & 0x80000000)){ skip(64); conf('value'); conf('value'); }
  }
  const outputs = [];
  for (let k = varint(); k > 0; k--){
    const asset = conf('asset'), value = conf('value'); conf('nonce');
    const script = bytes();
    outputs.push({
      script: toHex(script),
      value: value ? value.reduce((v, x) => v * 256n + BigInt(x), 0n) : null,   // big-endian
      asset: asset ? toHex(asset.slice().reverse()) : null,
    });
  }
  skip(4);                             // locktime
  const stripped = i;
  if (flags & 1){
    for (let k = 0; k < nIn; k++){
      bytes(); bytes();                // issuance and inflation-keys rangeproofs
      for (let w = varint(); w > 0; w--) bytes();
      for (let w = varint(); w > 0; w--) bytes();
    }
    for (let k = 0; k < outputs.length; k++){ bytes(); bytes(); }   // surjection proof, rangeproof
  }
  if (i !== b.length) throw new Error('transaction has trailing bytes');
  return { vsize: Math.ceil((stripped * 3 + b.length) / 4), inputs, outputs };
}
export const txVsize = (hex) => parseTx(hex).vsize;
// The size a fee is set from: the kit's own measure where it has one (SWK's
// Transaction.vsize(), equal to the node's), else this module's parser.
export function measuredVsize(ctx, hex){
  const T = ctx && ctx.lwk && ctx.lwk.Transaction;
  if (typeof T === 'function' && T.prototype && typeof T.prototype.vsize === 'function'){
    const t = new T(hex);
    try { return Number(t.vsize()); } finally { try { t.free && t.free(); } catch {} }
  }
  return txVsize(hex);
}

const toHex = (u8) => Array.from(u8, (x) => x.toString(16).padStart(2, '0')).join('');
function hexBytes(hex){
  const s = String(hex || '').trim();
  if (!/^([0-9a-f]{2})*$/i.test(s)) throw new Error('not a transaction');
  const out = new Uint8Array(s.length / 2);
  for (let k = 0; k < out.length; k++) out[k] = parseInt(s.substr(k * 2, 2), 16);
  return out;
}

// ---------------------------------------------------------------- statements

const statementBlocks = (ctx) => Number(ctx.statementBlocks ?? STATEMENT_BLOCKS);

// The expiry of a statement made at `tip`.
export function statementExpiry(ctx, tip){
  return Number(tip) + statementBlocks(ctx);
}

// A statement is signed for the genesis SWK takes from the wallet's network.
// One signed for another chain is refused by every node, so the wallet checks
// that the chain its explorer serves is that one before it signs.
export async function checkGenesis(ctx){
  let served = null;
  try { served = (await text(ctx, '/block-height/0')).toLowerCase(); } catch { served = null; }
  if (!/^[0-9a-f]{64}$/.test(served || ''))
    throw new Error('could not read which network the wallet is connected to; try again in a moment');
  const mine = String(ctx.network.genesisBlockHash()).toLowerCase();
  if (served !== mine)
    throw new Error('the wallet is connected to a different network than the one it signs for; reload the page');
}

// Which wasm entry points each feature needs. A wallet deployed against an
// older pkg/ has some of them and not others; offering "join a pool" without
// "leave a pool" would be a one-way door.
export function delegationSupported(lwk){
  return typeof lwk.findDelegationRecords === 'function'
      && typeof lwk.buildDelegationCreateTx === 'function'
      && typeof lwk.buildDelegationSpendTx === 'function'
      && typeof lwk.stakeRecordSigning === 'function'
      && stakingAddressSupported(lwk);
}
// Whether the kit's wallet holds the coins at the staking address (built with
// the staking key, SWK `stakingKeyCoins` and `spendableUtxos`). A kit without
// it ignores the key: those coins are neither counted nor spent, and every join
// would pay again, so staking is refused with it.
export function stakingAddressSupported(lwk){
  const W = lwk && lwk.Wollet && lwk.Wollet.prototype;
  return !!W && typeof W.stakingKeyCoins === 'function' && typeof W.spendableUtxos === 'function';
}

// A pool step's own transactions in a list, by kind: 'record' (creates a record
// of this key: a join's or a move's), 'leave' (spends a record and makes none),
// and 'payment' (one an unconfirmed record spends: a join's payment). History
// never replaces any of them, nor builds a child on a record or a payment: only
// a pool step changes a pool step. A waiting leave may be hurried by a child of
// the coin it returns. A join's payment spends only confirmed coins
// (paymentCoins). `txs`: [{ txid, hex, height }]; `records`: records known
// from elsewhere ({ txid, vout }), such as the one in force; `cache`: a Map kept
// between calls, by txid.
export function recordTxids(lwk, mine, txs, records = [], cache = null){
  const recs = new Set(records.filter(Boolean).map((r) => `${r.txid}:${r.vout}`));
  const read = [];
  for (const t of txs){
    let r = cache && cache.get(t.txid);
    if (!r){
      let found = [], inputs = [];
      try { found = lwk.findDelegationRecords(t.hex, mine) || []; } catch {}
      try { inputs = parseTx(t.hex).inputs; } catch {}
      r = { vouts: found.map((f) => Number(f.vout)), inputs };
      if (cache) cache.set(t.txid, r);
    }
    for (const v of r.vouts) recs.add(`${t.txid}:${v}`);
    read.push({ t, r });
  }
  const out = new Map();
  for (const { t, r } of read){
    if (r.vouts.length) out.set(t.txid, 'record');
    else if (r.inputs.some((i) => recs.has(`${i.txid}:${i.vout}`))) out.set(t.txid, 'leave');
  }
  for (const { t, r } of read)
    if (out.get(t.txid) === 'record' && t.height == null)
      for (const i of r.inputs) if (!out.has(i.txid)) out.set(i.txid, 'payment');
  return out;
}
export function unbondingSupported(lwk){
  return typeof lwk.buildUnbondTx === 'function'
      && typeof lwk.buildUnbondClaimTx === 'function'
      && typeof lwk.sequentiaUnbondScript === 'function'
      && typeof lwk.sequentiaStakeScript === 'function'
      && typeof lwk.unbondFeeCap === 'function'
      && typeof lwk.stakeRecordSigning === 'function';
}

// The chain tip a record spend is built against. Unknown is refused: the
// signature a record spend needs depends on the height of the block it enters,
// and guessing it wrong produces a transaction no block will take.
export async function chainTip(ctx){
  let tip = 0;
  try { tip = Number(await ctx.tipHeight()) || 0; } catch { tip = 0; }
  if (!Number.isInteger(tip) || tip <= 0)
    throw new Error('could not read the chain tip, and a staking transaction is signed for the height it enters at; try again in a moment');
  return tip;
}

// The signature the next block wants, in SWK's words ("legacy" | "segwitV0").
export function signingFor(ctx, tip){
  return ctx.lwk.stakeRecordSigning(ctx.network, tip, ctx.recordsV2Height ?? undefined);
}

// Build a record spend for the next block and make sure it still is: the tip
// is read again after building, and if a block arrived that moved the chain
// across the height where the signature changes, it is built again. A spend
// built for one side of that height is refused on the other.
export async function signedForNextBlock(ctx, build){
  for (let attempt = 0; attempt < 3; attempt++){
    const tip = await chainTip(ctx);
    const built = build(tip);
    const want = signingFor(ctx, tip);
    if (built.signing !== want)
      throw new Error(`the wallet built a ${built.signing} signature where the chain wants ${want}; refusing to broadcast it`);
    const after = await chainTip(ctx);
    if (signingFor(ctx, after) === built.signing) return built;
  }
  throw new Error('the chain is crossing the height where staking signatures change; try again in a minute');
}

async function json(ctx, path){
  const r = await ctx.esplora(path);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`explorer ${path}: HTTP ${r.status}`);
  return r.json();
}
async function text(ctx, path){
  const r = await ctx.esplora(path);
  if (!r.ok) throw new Error(`explorer ${path}: HTTP ${r.status}`);
  return (await r.text()).trim();
}

function readStore(ctx, key, fallback){
  try { const s = ctx.store.getItem(key); return s ? JSON.parse(s) : fallback; } catch { return fallback; }
}
function writeStore(ctx, key, value){
  if (value == null) ctx.store.removeItem(key);
  else ctx.store.setItem(key, JSON.stringify(value));
}

// The explorer is asked by explorerScriptHash (explorer-script-hash.js says why the reversed form
// must never be used: here it would read as "you are not delegating", the worst possible wrong
// answer for a feature whose whole promise is that you can always leave).

// ---------------------------------------------------------------- finding

// Up to this many pages (25 confirmed transactions each) of the staking key's
// P2WPKH history are read. That script also receives every block reward a solo
// staker earns, so the history can be long; a record created within the last
// couple of hundred transactions there is found by this pass, and an older one
// by the explorer probe.
const KEY_HISTORY_PAGES = 8;

// Records created by spending a coin of the staking key: every transaction in
// that key's P2WPKH history that spends from it, read for record outputs.
async function recordsFromKeyHistory(ctx, mine, strict = false){
  const spk = ctx.stakerScript();
  const sh = await explorerScriptHash(spk);
  const out = [];
  let path = `/scripthash/${sh}/txs`, lastConfirmed = null;
  for (let page = 0; page < KEY_HISTORY_PAGES; page++){
    const txs = await json(ctx, path);
    if (!Array.isArray(txs) || !txs.length) break;
    for (const t of txs){
      const spends = (t.vin || []).some(v => !v.is_coinbase && v.prevout && v.prevout.scriptpubkey === spk);
      if (!spends) continue;
      let hex; try { hex = await text(ctx, `/tx/${t.txid}/hex`); } catch (e) { if (strict) throw e; continue; }
      let found; try { found = ctx.lwk.findDelegationRecords(hex, mine); } catch (e) { if (strict) throw e; continue; }
      for (const f of found || [])
        out.push({ txid: t.txid, vout: f.vout, signer: f.signer, atoms: BigInt(f.value), join: true,
                   height: t.status && t.status.confirmed ? t.status.block_height : null });
    }
    const confirmed = txs.filter(t => t.status && t.status.confirmed);
    if (confirmed.length < 25) break;
    lastConfirmed = confirmed[confirmed.length - 1].txid;
    path = `/scripthash/${sh}/txs/chain/${lastConfirmed}`;
  }
  return out;
}

// Find this wallet's live delegation record: { txid, vout, atoms, signer,
// confirmed } or null. Every source is a candidate; the explorer decides which
// one is unspent and most recent. With `strict`, any lookup that did not answer
// (a history page, a transaction, a probe, an outspend) throws instead of
// reading as "no delegation": what decides to ask the owner of an idle stake
// must not take a failed read for one.
export async function findDelegation(ctx, { strict = false } = {}){
  let mine;
  try { mine = ctx.stakerPublicKey(); } catch { return null; }
  const byOutpoint = new Map();
  const add = (c) => byOutpoint.set(c.txid + ':' + c.vout, { ...byOutpoint.get(c.txid + ':' + c.vout), ...c });

  try { for (const c of await recordsFromKeyHistory(ctx, mine, strict)) add(c); }
  catch (e) { if (strict) throw e; /* an unreadable history must not stop the probe below */ }

  // A record paid for by the wallet's own coins, as records were made before
  // the chain required the staking key's coin. It stays live until moved or
  // reclaimed, so it is looked for whatever pool it names.
  try {
    for (const t of (ctx.walletTxs ? ctx.walletTxs() : [])) {
      let found; try { found = ctx.lwk.findDelegationRecords(t.hex, mine); } catch (e) { if (strict) throw e; continue; }
      // Only records the explorer did not name: the wallet's own history may be older than the
      // explorer's reading, and its "unconfirmed" must not override a height the explorer gave.
      for (const f of found || [])
        if (!byOutpoint.has(t.txid + ':' + f.vout))
          add({ txid: t.txid, vout: f.vout, signer: f.signer, atoms: BigInt(f.value), height: t.height ?? null });
    }
  } catch (e) { if (strict) throw e; /* an unreadable history must not stop the probe below */ }

  // The explorer's unspent outputs at the record script for each known signer.
  // This finds a record whatever created it, including a re-point (which
  // spends only the old record) and a record from before the staking key's
  // coin was required, and survives a restore onto a browser that remembers
  // nothing. Signers come first from this browser's hints, then the board.
  let probed = 0;
  for (const group of ctx.hints()){
    if (probed) break;
    for (const sg of group){
      let spk; try { spk = ctx.lwk.sequentiaDelegationScript(mine, sg); } catch { continue; }
      try {
        const utxos = await json(ctx, `/scripthash/${await explorerScriptHash(spk)}/utxo`);
        for (const u of utxos || []){
          add({ txid: u.txid, vout: u.vout, signer: sg, atoms: BigInt(u.value),
                height: (u.status && u.status.confirmed) ? u.status.block_height : null, unspent: true });
          probed++;
        }
      } catch (e) { if (strict) throw e; /* transient: the other signers still get their turn */ }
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
  // A spent record is followed to what spent it: a move spends the old record
  // and creates the new one in the same transaction, so the record in force is
  // found even when no hint names the pool it moved to.
  const seen = new Set();
  while (candidates.length){
    const c = candidates.shift();
    if (seen.has(c.txid + ':' + c.vout)) continue;
    seen.add(c.txid + ':' + c.vout);
    try {
      if (!c.unspent){
        const j = await json(ctx, `/tx/${c.txid}/outspend/${c.vout}`);
        if (j && j.spent){                          // superseded, or already reclaimed
          let found = [];
          if (j.txid && seen.size < 64){
            try { found = ctx.lwk.findDelegationRecords(await text(ctx, `/tx/${j.txid}/hex`), mine) || []; }
            catch (e) { if (strict) throw e; }
            for (const f of found)
              candidates.unshift({ txid: j.txid, vout: f.vout, signer: f.signer, atoms: BigInt(f.value), height: null });
          }
          // Spent by a leave still waiting for the network: the membership is as it was until the
          // leave is mined, so the record is reported, marked `leaving`.
          if (!found.length && j.txid && !(j.status && j.status.confirmed)){
            const st = await json(ctx, `/tx/${c.txid}/status`);
            if (st && st.confirmed) return { ...c, confirmed: true, leaving: j.txid };
          }
          continue;
        }
      }
      const st = await json(ctx, `/tx/${c.txid}/status`);
      if (!st) continue;                            // not on chain nor in the mempool
      c.confirmed = !!st.confirmed;
      // A record still in the mempool beside a confirmed live record of this key
      // can never be mined (one live record per key) while that one is: another
      // join of this key was mined first, and the confirmed one is in force. (A waiting move spends
      // its record, so that record is not live and is never taken for this.)
      if (!c.confirmed){
        const other = await confirmedLive(ctx, candidates, seen, strict);
        if (other) return other;
      }
      return c;
    } catch (e) { if (strict) throw e; /* transient: try the next candidate */ }
  }
  return null;
}

// The first of `rest` that is confirmed and unspent, or null.
async function confirmedLive(ctx, rest, seen, strict){
  for (const c of rest){
    if (seen.has(c.txid + ':' + c.vout) || c.height == null) continue;
    try {
      if (!c.unspent){
        const j = await json(ctx, `/tx/${c.txid}/outspend/${c.vout}`);
        if (j && j.spent) continue;
      }
      const st = await json(ctx, `/tx/${c.txid}/status`);
      if (st && st.confirmed) return { ...c, confirmed: true };
    } catch (e) { if (strict) throw e; }
  }
  return null;
}

// ---------------------------------------------------------------- stakes

// The two locks a Sequentia wallet has bonded with, both the network's shortest
// as consensus judges them (43,200 slots of 30 seconds, 15 days): a time-based
// CSV of 2,532 units of 512 seconds, ceil(43,200 × 30 / 512), which this wallet
// and Ambra bond with, and a height-based CSV of 43,200 blocks, which consensus
// counts in 30-second slots but lasts about 30 days at a block a minute, and
// which this wallet bonded with before. A stake of this wallet's key under
// either is found, shown and taken back here, whichever wallet made it.
export const HEIGHT_CSV = 43200;
export const TIME_CSV = (1 << 22) | 2532;
export const STAKE_CSVS = [HEIGHT_CSV, TIME_CSV];
const CSV_TIME_FLAG = 1 << 22;
const CSV_MASK = 0xffff;
export const isTimeCsv = (csv) => (Number(csv) & CSV_TIME_FLAG) !== 0;
/// What a time-based lock waits, in seconds.
export const csvSeconds = (csv) => (Number(csv) & CSV_MASK) * 512;

// The stakes of this wallet's key that the chain holds, for a browser that remembers none
// of them: a restore from the phrase, or the same phrase in another browser. The page
// keeps its stakes in its own storage, which a restore starts without, so its Stake tab
// said "No stakes yet" with the coins locked. They are the explorer's unspent outputs at
// the staking script of the wallet's key and `csv`, and at the key's unbonding script, an
// unbonding output leading back through its transaction to the stake it came from.
// Answers entries in the shape the page keeps ({ pubkey, csv, txid, atoms, time }, txid
// the bond's). A stake already claimed back is not found: nothing is left to do with it.
export async function findStakes(ctx, csv){
  let mine;
  try { mine = ctx.stakerPublicKey(); } catch { return []; }
  const at = (st) => (st && st.confirmed && st.block_time) ? st.block_time * 1000 : Date.now();
  const out = new Map();
  const stakeSpk = ctx.lwk.sequentiaStakeScript(mine, csv);
  for (const u of (await json(ctx, `/scripthash/${await explorerScriptHash(stakeSpk)}/utxo`)) || [])
    if (!out.has(u.txid)) out.set(u.txid, { pubkey: mine, csv, txid: u.txid, atoms: String(u.value), time: at(u.status) });
  const unbondSpk = ctx.lwk.sequentiaUnbondScript(mine);
  for (const u of (await json(ctx, `/scripthash/${await explorerScriptHash(unbondSpk)}/utxo`)) || []){
    const tx = await json(ctx, `/tx/${u.txid}`);
    const vin = ((tx && tx.vin) || []).find(v => v.prevout && v.prevout.scriptpubkey === stakeSpk);
    if (!vin || out.has(vin.txid)) continue;
    const bond = await json(ctx, `/tx/${vin.txid}/status`);
    out.set(vin.txid, { pubkey: mine, csv, txid: vin.txid, atoms: String(vin.prevout.value), time: at(bond) });
  }
  return [...out.values()];
}

// ---------------------------------------------------------------- joining

// The record's transaction spending a coin of the staking key (output `coinVout`
// of `coinTxHex`, or its first such coin), with a statement made at `tip`,
// paying `fee`. The record holds what the coin holds less the fee, so the
// transaction has no change.
function buildCreate(ctx, { coinTxHex, coinVout, coinAtoms, signer, tip, fee }){
  const record = BigInt(coinAtoms) - BigInt(fee);
  if (record < minRecordAtoms(ctx)) throw new Error(JOIN_COIN_SHORT);
  const built = ctx.lwk.buildDelegationCreateTx({
    mnemonic: ctx.mnemonic(),
    coinTxHex,
    ...(coinVout != null ? { coinVout } : {}),
    signer,
    recordValue: record.toString(),
    feeAtoms: fee.toString(),
    locktime: tip,
    tipHeight: tip,
    expiryHeight: statementExpiry(ctx, tip),
  }, ctx.network);
  if (built.changeValue !== '0') throw new Error('the coin set aside for joining holds more than the record and its fee');
  noStatementRefused(built);
  return built;
}
// A kit that answers no expiry signs no statement: its record is refused by
// every node from the chain's stake-authorization height, so it is not sent.
function noStatementRefused(built){
  if (built.expiryHeight == null)
    throw new Error('this wallet build cannot sign for staking pools any more; reload the page to update it');
}

// ---------------------------------------------------------------- the staking address's coins

// The coins at the wallet's staking address (the staking key's P2WPKH) that can
// fund a record: the Sequence token, explicit, spendable now (a block reward
// once mature), whatever put them there: a join that did not finish, a pool's
// payout, anyone's payment. They are the wallet's own coins: the kit's wallet,
// built with the staking key, counts them in its balance, spends them in an
// ordinary send and lists them (`ctx.keyCoins`, from `Wollet.stakingKeyCoins()`).
// Answers [{ txid, vout, atoms, confirmed }], smallest first.
export async function stakingAddressCoins(ctx){
  const coins = typeof ctx.keyCoins === 'function' ? (await ctx.keyCoins()) || [] : [];
  return coins.slice().sort((a, b) => (a.atoms < b.atoms ? -1 : a.atoms > b.atoms ? 1 : 0));
}

// The coin a join spends at the staking address, when one is there: the
// smallest confirmed coin that holds at least a full join (what a join puts in
// plus the record's fee) and at most twice that. A record is funded only by a
// confirmed coin, or by the coin its own join's payment makes. A coin below a
// full join is never used
// either, so what is kept with the pool is a full join or more. A larger coin,
// such as a pool's payout, is not locked into a record: the join then pays an
// exact coin from the balance, which may itself spend that larger coin. Null:
// the join pays first, and its record spends the coin that payment makes.
// Which coin it is does not concern the person: the review shows the pool, what
// is kept with it and the fees.
export async function keyCoinFor(ctx){
  const full = joinRecordAtoms(ctx) + feeFor(ctx, 'create');
  return (await stakingAddressCoins(ctx)).find((c) => c.confirmed && c.atoms >= full && c.atoms <= 2n * full) || null;
}

// The coins a join's payment may spend: confirmed, explicit coins of the stake's
// asset, largest first; the payment takes the fewest of them that cover it and
// its fee. A join moves nothing but the stake's asset, so no other asset is
// spent and no change comes back blinded, and it spends no unconfirmed coin.
// `coins`: [{ asset, explicit, height, atoms }], `height` null
// while unconfirmed.
export function paymentCoins(coins, policyHex){
  return coins.filter((c) => c.height != null && c.explicit && c.asset === policyHex)
    .sort((a, b) => (BigInt(b.atoms) > BigInt(a.atoms) ? 1 : BigInt(b.atoms) < BigInt(a.atoms) ? -1 : 0));
}
// A join's payment that the coins it may spend cannot build: the kit's own
// refusal ("Insufficient funds: missing N units …", after every such coin was
// handed to it), turned into what the join needs in all: those coins and the
// missing part (`need`, null when the kit gave no figure). No fixed margin
// decides it. Code 'join-short'.
export function joinShortError(kitError, tried){
  const m = /missing (\d+) units/i.exec(String(kitError?.message ?? kitError));
  const e = new Error(String(kitError?.message ?? kitError ?? 'Insufficient funds'));
  e.code = 'join-short';
  e.need = m ? BigInt(tried) + BigInt(m[1]) : null;
  e.cause = kitError;
  return e;
}
// Where the stake's asset a join needs is, when the coins a payment may spend do
// not cover it: 'arriving' when the rest is in coins not in a block yet,
// 'confidential' when part of it is in confidential coins, 'short' when the
// wallet does not hold it on the chain at all, null when the payment's coins
// cover it. `coins` as for paymentCoins.
export function joinCoinsShort(coins, policyHex, need){
  const sum = (f) => coins.filter((c) => c.asset === policyHex && f(c)).reduce((t, c) => t + BigInt(c.atoms), 0n);
  const ready = sum((c) => c.height != null && c.explicit);
  if (ready >= need) return null;
  const arriving = sum((c) => c.height == null && c.explicit), hidden = sum((c) => !c.explicit);
  if (ready + arriving >= need) return 'arriving';
  if (ready + arriving + hidden >= need) return 'confidential';
  return 'short';
}

// ---------------------------------------------------------------- joining: review, then sign once

// A join, worked out without signing anything: what its review shows. With
// `keyCoin` (keyCoinFor), that coin is spent and nothing is paid; otherwise the
// wallet pays its staking address the record and the record's fee, in a
// payment `ctx.planAuthorization` builds unsigned. The record's fee is priced
// at the shared size (VBYTES.create), the most it is built at, and is what the
// record's transaction pays, so what is kept with the pool is what the review
// shows.
export async function planJoin(ctx, target, { keyCoin } = {}){
  requireRates(ctx);
  target = String(target || '').trim().toLowerCase();
  if (!/^0[23][0-9a-f]{64}$/.test(target)) throw new Error(BAD_POOL_KEY);
  const controller = ctx.stakerPublicKey();
  if (target === controller) throw new Error('that is your own staking key; delegating to yourself is what already happens with no pool at all');
  const createFee = feeFor(ctx, 'create');
  if (keyCoin){
    const recordAtoms = BigInt(keyCoin.atoms) - createFee;
    if (recordAtoms < minRecordAtoms(ctx)) throw new Error('what this join would put with the pool could not pay for leaving it; nothing was sent');
    return { kind: 'join', signer: target, recordAtoms, createFee, payment: null,
             keyCoin: { txid: keyCoin.txid, vout: Number(keyCoin.vout), atoms: BigInt(keyCoin.atoms) } };
  }
  const recordAtoms = joinRecordAtoms(ctx);
  // A context without an unsigned build (the regtest tools) signs its payment on Confirm only.
  const payment = ctx.planAuthorization
    ? await ctx.planAuthorization(controller, recordAtoms + createFee)
    : { atoms: recordAtoms + createFee, fee: null };
  return { kind: 'join', signer: target, recordAtoms, createFee, payment, keyCoin: null };
}
export const BAD_POOL_KEY = 'Pick a pool above, or paste a pool\u2019s key.';

// A planned join, signed now (on Confirm): the payment, when there is one, and
// the record that spends its coin, both signed before either is sent. Checked
// against the plan: the coin it named is the coin used, the record holds what
// was shown, and no fee is higher than shown and none under the network's
// minimum on the built size. Otherwise nothing is sent and the step has
// changed (code 'step-changed'). Sends nothing (sendJoin does).
export async function executeJoin(ctx, plan){
  requireRates(ctx);
  await checkGenesis(ctx);
  const tip = await chainTip(ctx);
  const enough = (fee, vsize) => fee >= floorFeeAtoms(ctx, vsize);
  if (plan.keyCoin){
    const c = plan.keyCoin;
    const os = await json(ctx, `/tx/${c.txid}/outspend/${c.vout}`);
    if (os && os.spent) stepChanged('coin');
    const coinTxHex = await text(ctx, `/tx/${c.txid}/hex`);
    const built = buildCreate(ctx, { coinTxHex, coinVout: c.vout, coinAtoms: c.atoms, signer: plan.signer, tip, fee: plan.createFee });
    const vsize = measuredVsize(ctx, built.rawHex);
    if (!enough(plan.createFee, vsize)) stepChanged('fee');
    return { signer: plan.signer, authHex: null, authTxid: c.txid, authFee: null, coinVout: c.vout,
             coinAtoms: c.atoms, keyCoin: true,
             createHex: built.rawHex, createTxid: built.txid, recordAtoms: BigInt(built.recordValue),
             createFee: plan.createFee, createVsize: vsize, expiry: built.expiryHeight };
  }
  const coinAtoms = plan.recordAtoms + plan.createFee;
  const auth = ctx.signPlannedAuthorization
    ? await ctx.signPlannedAuthorization(plan.payment)          // refuses (step-changed) when its coins are gone
    : await ctx.signAuthorization(ctx.stakerPublicKey(), coinAtoms);
  if (plan.payment.fee != null && (auth.fee == null || BigInt(auth.fee) !== BigInt(plan.payment.fee))) stepChanged('fee');
  if (auth.fee != null && !enough(BigInt(auth.fee), measuredVsize(ctx, auth.hex))) stepChanged('fee');
  const built = buildCreate(ctx, { coinTxHex: auth.hex, coinAtoms, signer: plan.signer, tip, fee: plan.createFee });
  const vsize = measuredVsize(ctx, built.rawHex);
  if (!enough(plan.createFee, vsize)) stepChanged('fee');
  if (BigInt(built.recordValue) !== plan.recordAtoms) stepChanged('record');
  return { signer: plan.signer, authHex: auth.hex, authTxid: auth.txid, authFee: auth.fee ?? null,
           coinAtoms, keyCoin: false,
           createHex: built.rawHex, createTxid: built.txid, recordAtoms: BigInt(built.recordValue),
           createFee: plan.createFee, createVsize: vsize, expiry: built.expiryHeight };
}
// Both at once, for what has no review between them (the regtest tools).
export async function prepareJoin(ctx, target, opts = {}){
  return executeJoin(ctx, await planJoin(ctx, target, opts));
}

// ---------------------------------------------------------------- sending, and what is kept

// The one note a wallet keeps about its pool steps: the last record it sent
// ({ txid, expiry, at, kind, signer, tried, sent, spends }), stored under its staking key and
// read for that key alone. `at` is the tip it was sent at; `sent` is set once
// the network took the record from this page; `tried` is set before the
// record's broadcast is called (a note without it counts as tried); `spends` is
// the coin the record spends. Any answer but "mined" reads as a step waiting, so a partial or stale
// reading cannot invite a second payment, until the record is known gone: where
// the statements rule binds, once the last block it can be mined in is on the
// chain (a node drops it on connecting that block); before it binds, a record
// does not expire, and the note ends only when the record is seen mined, its
// coin is spent by another transaction in a block, the kit's ceiling is
// reached, or (its broadcast never attempted) its coin reads unspent. Afterwards
// the page says once that the step did not go through. It holds nothing that can be signed or sent; losing it changes no
// coin.
export const LAST_RECORD_KEY = 'swk.sequentia.lastRecord';
// What the page says once, a list under the staking key: { kind: 'dropped' }
// (a record this page sent, which the network dropped), { kind: 'failed' } (a
// step that did not go through, its record perhaps never sent), and
// { kind: 'earlier', txid } (a join an earlier version of the wallet kept: said
// only once the chain shows its record neither mined nor waiting, and
// discarded for good once it is seen mined).
export const NOTICE_KEY = 'swk.sequentia.stakeNotice';
// The kit's ceiling for any statement's expiry, in blocks past the tip (SWK
// sequentia_stake_records.rs RECORD_STATEMENT_MAX_EXPIRY_BLOCKS): the note never
// guards past it.
export const RECORD_MAX_EXPIRY_BLOCKS = 10080;
// The notes kept beside the newest one, newest first: a note the chain ended (`ended`: { by:
// 'record' | 'spender', txid }), kept until the kit's ceiling because a replaced block can undo
// that ending; and a note a newer step of this wallet followed (`superseded`), kept until its own
// facts end it.
export const EARLIER_RECORDS_KEY = 'swk.sequentia.earlierRecords';
const noteKey = (ctx) => `${LAST_RECORD_KEY}.${ctx.stakerPublicKey()}`;
const earlierKey = (ctx) => `${EARLIER_RECORDS_KEY}.${ctx.stakerPublicKey()}`;
const noticeKey = (ctx) => `${NOTICE_KEY}.${ctx.stakerPublicKey()}`;
// What "Remove this wallet" clears for a staking key.
export function forgetStakeNotes(store, stakerPublicKey){
  for (const k of [LAST_RECORD_KEY, EARLIER_RECORDS_KEY, NOTICE_KEY]) try { store.removeItem(`${k}.${stakerPublicKey}`); } catch {}
}
const HEX64 = /^[0-9a-f]{64}$/;
function validNote(n){
  return !!n && typeof n === 'object' && HEX64.test(String(n.txid)) && Number.isInteger(n.at) && n.at >= 0
    && (n.expiry == null || (Number.isInteger(n.expiry) && n.expiry > 0))
    && (n.spends == null || (HEX64.test(String(n.spends.txid)) && Number.isInteger(n.spends.vout) && n.spends.vout >= 0))
    && (n.tried == null || typeof n.tried === 'boolean')
    && (n.ended == null || (typeof n.ended === 'object' && (n.ended.by === 'record' || n.ended.by === 'spender') && HEX64.test(String(n.ended.txid))));
}
// Every note for this key, newest first (a malformed one is dropped).
function readNotes(ctx){
  const out = [];
  const last = readStore(ctx, noteKey(ctx), null);
  if (last != null){ if (validNote(last)) out.push(last); else writeStore(ctx, noteKey(ctx), null); }
  const list = readStore(ctx, earlierKey(ctx), []);
  for (const n of Array.isArray(list) ? list : []) if (validNote(n) && !out.some((o) => o.txid === n.txid)) out.push(n);
  return out;
}
function writeNotes(ctx, notes){
  writeStore(ctx, noteKey(ctx), notes[0] || null);
  writeStore(ctx, earlierKey(ctx), notes.length > 1 ? notes.slice(1, 16) : null);
}
// The newest note, or null.
function readNote(ctx){ return readNotes(ctx)[0] || null; }
// Change one note, found by its record's txid (`f` returns the new note, or null to remove it):
// a note is changed or removed only by the reading that still finds it, so two readings that
// overlap conclude once. -> whether it was found.
function updateNote(ctx, txid, f){
  const notes = readNotes(ctx);
  const i = notes.findIndex((n) => n.txid === txid);
  if (i < 0) return false;
  const v = f(notes[i]);
  if (v == null) notes.splice(i, 1); else notes[i] = v;
  writeNotes(ctx, notes);
  return true;
}
function clearNote(ctx, note){ return updateNote(ctx, note.txid, () => null); }
// A new step's note: the newest; every note before it is kept, one still waiting marked as
// followed by this step.
function pushNote(ctx, note){
  writeNotes(ctx, [note, ...readNotes(ctx).filter((n) => n.txid !== note.txid).map((n) => (n.ended ? n : { ...n, superseded: true }))]);
}
// The records this wallet's notes name: the page keeps them in its own replay while a note can come back.
export function keptNoteTxids(ctx){
  try { return readNotes(ctx).map((n) => n.txid); } catch { return []; }
}
// The last height the noted record can be mined in: its expiry (a node drops it
// on connecting that block, unless that block took it), or a statement's window from when it was
// sent when it carries none; never past the kit's ceiling.
export function noteLastHeight(note, tip){
  const own = note.expiry != null ? Number(note.expiry) : Number(note.at) + STATEMENT_BLOCKS;
  return Math.min(own, Number(note.at) + RECORD_MAX_EXPIRY_BLOCKS, Number(tip) + RECORD_MAX_EXPIRY_BLOCKS);
}
function addNotice(ctx, notice){
  const list = readStore(ctx, noticeKey(ctx), []);
  const all = Array.isArray(list) ? list : [];
  if (!all.some((n) => n && n.kind === notice.kind && (n.txid ?? null) === (notice.txid ?? null))) all.push(notice);
  writeStore(ctx, noticeKey(ctx), all);
}
// What earlier versions of this wallet kept to finish a join later. Dropped at
// the first start (dropLegacyJoin): any coin such a join left at the staking
// address is the wallet's like any other.
const LEGACY_KEYS = ['swk.sequentia.pendingDelegation', 'swk.sequentia.retiredJoin'];
export function dropLegacyJoin(ctx){
  let found = false, txid = null;
  for (const k of LEGACY_KEYS){
    const v = readStore(ctx, k, null);
    if (v == null) continue;
    found = true;
    txid = txid || (v && (v.createTxid || v.replaces)) || null;
    writeStore(ctx, k, null);
  }
  if (found) addNotice(ctx, { kind: 'earlier', txid: /^[0-9a-f]{64}$/.test(String(txid)) ? txid : null });
  return found;
}
// The notices ready to be said, each taken once: 'dropped' and 'failed' at
// once, 'earlier' once a reading has shown its record neither mined nor
// waiting (stakingState marks it `ready`).
export function takeNotice(ctx){
  const list = readStore(ctx, noticeKey(ctx), []);
  if (!Array.isArray(list) || !list.length) return [];
  const ready = list.filter((n) => n && (n.kind !== 'earlier' || n.ready));
  const rest = list.filter((n) => n && n.kind === 'earlier' && !n.ready);
  writeStore(ctx, noticeKey(ctx), rest.length ? rest : null);
  return ready;
}

// Said when the network refused the record after the payment went out. Another
// device's step may have spent the payment's coin since, so it says what this
// step did and where to look, not where the value is.
export const JOIN_HALF = 'The network did not take the membership, and this step sent nothing more. Your balance shows what this wallet holds.';
export const STEP_WAITS = 'A step with a pool is already waiting for the network, or this wallet is in a pool now. '
  + 'Nothing was sent.';
function refuseNotNow(){ const e = new Error(STEP_WAITS); e.code = 'not-now'; throw e; }
// A move past its record's last block that this wallet cannot see, before nodes drop such a step
// (stakingState's `waiting.unsure`, kind 'move'), may be done again, or the membership left: the
// new step spends the same record as the earlier one, so at most one of the two can be in a block.
// A node that still has the earlier one takes the new one as its replacement when it pays enough
// more, and otherwise refuses it as a conflict: only then is the earlier one known to be waiting,
// and said so (EARLIER_WAITS). Both notes are kept, the newest shown; each ends by its own facts.
export const EARLIER_WAITS = 'The earlier step with this pool is still waiting for the network, so this one was not taken. '
  + 'Nothing more was sent.';
const CONFLICT = /txn-mempool-conflict|rejecting replacement|insufficient fee|not enough additional fees/i;
const mayRedo = (s) => !!(s.waiting && s.waiting.unsure && s.waiting.kind === 'move');
function earlierWaits(ctx, earlier){
  updateNote(ctx, earlier.txid, (n) => ({ ...n, sent: true }));
  const e = new Error(EARLIER_WAITS); e.code = 'not-now'; throw e;
}
// The coin a record transaction spends (a join's coin, or the record a move
// spends): what tells, before the statements rule binds, whether it can still
// be mined. Null when it cannot be read.
function firstInput(hex){
  try { const i = parseTx(hex).inputs[0]; return i ? { txid: i.txid, vout: i.vout } : null; } catch { return null; }
}
// Whether nodes drop a record whose statement has expired at `height`: only
// where this network's rule height is known and reached (`ctx.statementRuleHeight`).
function ruleBindsAt(ctx, height){
  const rule = ctx.statementRuleHeight;
  return rule != null && Number(rule) <= Number(height);
}
// The record is about to be broadcast: from the moment the call is made it may
// reach the network, so the note says so before the call, never after it.
function markTried(ctx, txid){ updateNote(ctx, txid, (n) => ({ ...n, tried: true })); }
function markSent(ctx, txid){ updateNote(ctx, txid, (n) => ({ ...n, sent: true })); }

// Send a signed join: only while the wallet reads as in no pool with nothing
// waiting (a strict reading), with the note written first. The payment, then
// the record, in the same action. A refusal of the payment sends nothing; a
// refusal of the record after the payment went out says so at once (JOIN_HALF).
export async function sendJoin(ctx, p){
  const s = await stakingState(ctx);
  if (s.state !== 'none') refuseNotNow();
  const before = readNotes(ctx);
  pushNote(ctx, { txid: p.createTxid, expiry: p.expiry ?? null, at: Number(s.tip), kind: 'join', signer: p.signer, sent: false,
    tried: false, spends: firstInput(p.createHex) });
  let authTxid = p.authTxid;
  if (!p.keyCoin){
    try { authTxid = await ctx.broadcast(p.authHex); }
    catch (e) { if (nodeRefused(e)) writeNotes(ctx, before); throw e; }
  }
  markTried(ctx, p.createTxid);
  let createTxid;
  try { createTxid = await ctx.broadcast(p.createHex); }
  catch (e) {
    if (!nodeRefused(e)) throw e;
    writeNotes(ctx, before);
    if (!p.keyCoin){ const h = new Error(JOIN_HALF); h.code = 'join-half'; h.cause = e; throw h; }
    throw e;
  }
  markSent(ctx, p.createTxid);
  return { authTxid, createTxid };
}
// Send a signed move: only while the membership it moves is in force with
// nothing waiting, with the note written first.
export async function sendMove(ctx, built, plan){
  const s = await stakingState(ctx);
  if (s.state !== 'in-pool' || (s.waiting && !mayRedo(s)) || !s.record || s.record.txid !== plan.record.txid) refuseNotNow();
  const before = readNotes(ctx);
  const earlier = s.waiting ? before.find((n) => n.txid === s.waiting.txid) || null : null;
  // Marked tried before the call: from here on it may reach the network.
  pushNote(ctx, { txid: built.txid, expiry: built.expiryHeight ?? null, at: Number(s.tip), kind: 'move', signer: plan.target, sent: false,
    tried: true, spends: firstInput(built.rawHex) });
  let txid;
  try { txid = await ctx.broadcast(built.rawHex); }
  catch (e) {
    if (nodeRefused(e)){
      writeNotes(ctx, before);
      if (earlier && CONFLICT.test(String((e && e.message) || e))) earlierWaits(ctx, earlier);
    }
    throw e;
  }
  markSent(ctx, built.txid);
  return txid;
}
// Send a signed leave: only while the membership is in force with nothing waiting, or with a move
// that may be done again (mayRedo). That move's note is kept, marked as followed by this step: it
// ends by its own facts (the leave or the move in a block), and says nothing then.
export async function sendLeave(ctx, built, plan){
  const s = await stakingState(ctx);
  if (s.state !== 'in-pool' || (s.waiting && !mayRedo(s)) || !s.record || s.record.txid !== plan.record.txid) refuseNotNow();
  const earlier = s.waiting ? readNotes(ctx).find((n) => n.txid === s.waiting.txid) || null : null;
  let txid;
  try { txid = await ctx.broadcast(built.rawHex); }
  catch (e) { if (earlier && nodeRefused(e) && CONFLICT.test(String((e && e.message) || e))) earlierWaits(ctx, earlier); throw e; }
  if (earlier) updateNote(ctx, earlier.txid, (n) => ({ ...n, superseded: true }));
  return txid;
}

// ---------------------------------------------------------------- what the wallet reads

// One note, settled against the chain. -> { note, st, last } while it still waits, else null
// (throws when a reading does not answer: then nothing is concluded).
//   Ended by the chain (its record in a block, or the coin it spends spent by another transaction
//   that is in a block): kept, marked `ended`, and that ending is checked again on every reading,
//   since a replaced block can undo it; undone, the note waits again exactly as it was. Removed at
//   the kit's ceiling. A spender ends a note only once corroborated: its transaction read, one of
//   its inputs the note's coin, its status naming a block.
//   Deleted, and its record dropped from the page's replay (ctx.forgetOwnTx), when it can never be
//   mined: past its last block where the statements rule binds, at the kit's ceiling, or, past its
//   last block, its broadcast never attempted and its coin unspent. Before the rule binds a record
//   does not expire, and one answer that its coin is unspent does not show that no node holds a
//   record that may have been sent.
// A step that did not go through is said once (not for a note a newer step of this wallet
// followed); `out.dropped` asks the page to read the wallet again.
async function settleNote(ctx, note, tip, out, settled){
  const ceiling = Number(note.at) + RECORD_MAX_EXPIRY_BLOCKS;
  if (note.ended){
    if (Number(tip) >= ceiling){ if (clearNote(ctx, note)) forget(ctx, note); return null; }
    if (await endingHolds(ctx, note)) return null;
    const { ended, ...again } = note;
    updateNote(ctx, note.txid, () => again);
    withdrawNotice(ctx, note.txid, settled);
    note = again;
  }
  // An earlier version's note that does not name its coin: taken from its record's first input,
  // from the wallet's own copy or the explorer's, when either has it.
  if (!note.spends){
    const spends = await recordCoin(ctx, note.txid);
    if (spends){ updateNote(ctx, note.txid, (n) => ({ ...n, spends })); note = { ...note, spends }; }
  }
  const st = await json(ctx, `/tx/${note.txid}/status`);
  if (st && st.confirmed){ endNote(ctx, note, { by: 'record', txid: note.txid }); withdrawNotice(ctx, note.txid, settled); return null; }
  const last = noteLastHeight(note, tip);
  if (!st){
    if (Number(tip) >= last && (ruleBindsAt(ctx, last + 1) || Number(tip) >= ceiling)){ dropNote(ctx, note, out); return null; }
    if (note.spends){
      const os = await json(ctx, `/tx/${note.spends.txid}/outspend/${note.spends.vout}`);
      if (!os) throw new Error('no answer for the note\'s coin');
      if (os.spent && os.txid !== note.txid && os.status && os.status.confirmed){
        if (!HEX64.test(String(os.txid)) || !(await spenderInBlock(ctx, os.txid, note.spends))) throw new Error('a spender not corroborated');
        endNote(ctx, note, { by: 'spender', txid: os.txid });
        if (!note.superseded) addNotice(ctx, note.sent ? { kind: 'dropped', txid: note.txid } : { kind: 'failed', txid: note.txid });
        out.dropped = note.txid;
        return null;
      }
      if (Number(tip) >= last && !os.spent && note.tried === false){ dropNote(ctx, note, out); return null; }
    }
  }
  // Seen in the network: from now on it is known to have been sent.
  if (st && !note.sent) markSent(ctx, note.txid);
  return { note, st, last };
}
function endNote(ctx, note, ended){ updateNote(ctx, note.txid, (n) => ({ ...n, ended })); }
// A "did not go through" notice belongs to the ending that gave it: when that ending is undone, or
// the note's record is mined, it is withdrawn, whether the page has taken it yet or not
// (`settled.withdrawn` names the records for the page, carried by stakingState's one exit). A later
// ending gives it again, once.
function withdrawNotice(ctx, txid, settled){
  const list = readStore(ctx, noticeKey(ctx), []);
  if (Array.isArray(list)){
    const rest = list.filter((n) => !(n && (n.kind === 'dropped' || n.kind === 'failed') && n.txid === txid));
    if (rest.length !== list.length) writeStore(ctx, noticeKey(ctx), rest.length ? rest : null);
  }
  if (!settled.withdrawn.includes(txid)) settled.withdrawn.push(txid);
}
function forget(ctx, note){ try { if (ctx.forgetOwnTx) ctx.forgetOwnTx(note.txid); } catch {} }
function dropNote(ctx, note, out){
  if (!clearNote(ctx, note)) return;
  if (!note.superseded) addNotice(ctx, note.sent ? { kind: 'dropped', txid: note.txid } : { kind: 'failed', txid: note.txid });
  forget(ctx, note);
  out.dropped = note.txid;
}
// Whether an ending is still a fact of the chain (throws when the reading does not answer).
async function endingHolds(ctx, note){
  if (note.ended.by === 'record'){
    const st = await json(ctx, `/tx/${note.txid}/status`);
    return !!(st && st.confirmed);
  }
  return !!note.spends && spenderInBlock(ctx, note.ended.txid, note.spends);
}
// Whether transaction `txid` spends `coin` and is in a block, read from the transaction itself.
async function spenderInBlock(ctx, txid, coin){
  const t = await json(ctx, `/tx/${txid}`);
  if (!t) return false;
  const spends = Array.isArray(t.vin) && t.vin.some((v) => v && v.txid === coin.txid && Number(v.vout) === Number(coin.vout));
  const inBlock = !!(t.status && t.status.confirmed && (HEX64.test(String(t.status.block_hash)) || Number.isInteger(t.status.block_height)));
  return spends && inBlock;
}
// The first input of a record transaction, from the wallet's own copy, else the explorer's;
// null when neither has it.
async function recordCoin(ctx, txid){
  try { for (const t of (ctx.walletTxs ? ctx.walletTxs() : [])) if (t && t.txid === txid && t.hex) { const c = firstInput(t.hex); if (c) return c; } } catch {}
  try { const hex = await text(ctx, `/tx/${txid}/hex`); return firstInput(hex); } catch { return null; }
}

// Where this wallet stands with pools, read from the chain and the mempool:
//   'in-pool'  a record of this key is mined (`record`); `waiting` is set too
//              when another record of this key waits
//   'leaving'  that record is being left: the leave waits for the network
//   'waiting'  a record of this key waits for the network (`waiting`: { txid,
//              signer, expiry, kind: 'join' | 'move' }), or the note says one
//              was sent and the chain has not shown it mined
//   'none'     no record mined and none waiting
//   'unknown'  a lookup did not answer: nothing is concluded
// Pool steps are offered only in 'none' (Join) and in 'in-pool' with nothing
// waiting (Move, Leave); taking a stake back and returning it, in every state.
// `dropped` names a record of the note that the network dropped in this
// reading: the page forgets it (ctx.forgetOwnTx), so nothing brings it back.
// What the page says once is taken with takeNotice.
// What one reading changed in the notes reaches the page whatever the reading ends as: every exit
// of the reading goes through this one, which carries `withdrawn` (the records whose "did not go
// through" this reading withdrew) on an answer and on "unknown" alike. A withdrawal made before a
// later lookup failed is not made again by the next reading, so it must not be lost here.
export async function stakingState(ctx){
  const settled = { withdrawn: [] };
  let r;
  try { r = await readStakingState(ctx, settled); } catch { r = { state: 'unknown' }; }
  return settled.withdrawn.length ? { ...r, withdrawn: [...settled.withdrawn] } : r;
}
async function readStakingState(ctx, settled){
  let tip, live, waiting;
  try {
    tip = await chainTip(ctx);
    live = await findDelegation(ctx, { strict: true });
    waiting = await waitingRecords(ctx, { except: live ? live.txid : undefined });
  } catch { return { state: 'unknown' }; }
  let out;
  if (live && live.confirmed){
    out = { state: live.leaving ? 'leaving' : 'in-pool', record: live, waiting: waiting[0] || null };
  } else if (live){
    out = { state: 'waiting', record: null, waiting: await waitingOf(ctx, live) };
  } else if (waiting.length){
    out = { state: 'waiting', record: null, waiting: waiting[0] };
  } else out = { state: 'none', record: null, waiting: null };
  // The notes: a record this wallet sent waits, whatever the readings show, until the chain
  // ends it (settleNote). The newest one still waiting is what the page shows; every one still
  // waiting keeps a second step from being offered.
  let shown = null;
  for (const n of readNotes(ctx)){
    let r;
    try { r = await settleNote(ctx, n, tip, out, settled); } catch { return { state: 'unknown' }; }
    if (r && !shown) shown = r;
  }
  if (shown && (out.state === 'none' || (out.state === 'in-pool' && !out.waiting))){
    const { note, st, last } = shown;
    const w = { txid: note.txid, signer: note.signer, expiry: note.expiry != null ? last : null, kind: note.kind, unseen: true };
    // Past its last block, not in a block, and the network the wallet reads does not show it,
    // whether it was never seen there or was seen and is gone: this wallet cannot tell whether
    // the network still has it. It waits until the ceiling (`until`), unless a fact of the chain
    // ends it first. A note that does not name the coin its record spends (`noCoin`, written by an
    // earlier version, its record unreadable) can only be ended by its record or the ceiling.
    if (!st && tip >= last){
      w.unsure = true;
      w.until = Number(note.at) + RECORD_MAX_EXPIRY_BLOCKS;
      if (!note.spends) w.noCoin = true;
    }
    out = out.state === 'none' ? { ...out, state: 'waiting', record: null, waiting: w } : { ...out, waiting: w };
  }
  // A join an earlier version kept: discarded for good once its record is seen
  // mined, kept unsaid while it waits, ready to be said once the chain does not
  // know it.
  const list = readStore(ctx, noticeKey(ctx), []);
  if (Array.isArray(list) && list.some((n) => n && n.kind === 'earlier' && !n.ready)){
    const next = [];
    for (const n of list){
      if (!n || n.kind !== 'earlier' || n.ready || !n.txid){ if (n) next.push(n.kind === 'earlier' ? { ...n, ready: true } : n); continue; }
      let st;
      try { st = await json(ctx, `/tx/${n.txid}/status`); } catch { return { state: 'unknown' }; }
      if (st && st.confirmed) continue;
      next.push(st ? n : { ...n, ready: true });
    }
    writeStore(ctx, noticeKey(ctx), next.length ? next : null);
  }
  return { ...out, tip };
}
// A waiting record as the page shows it: its pool, the expiry read from the
// record itself, and whether it joins (spends a coin of the staking address)
// or moves (spends a record).
async function waitingOf(ctx, r){
  const hex = await text(ctx, `/tx/${r.txid}/hex`);
  const tx = await json(ctx, `/tx/${r.txid}`);
  const spk = ctx.stakerScript();
  const join = !!(tx && (tx.vin || []).some((v) => v.prevout && v.prevout.scriptpubkey === spk));
  return { txid: r.txid, signer: r.signer, atoms: r.atoms != null ? BigInt(r.atoms) : null, expiry: statementExpiryIn(hex), kind: join ? 'join' : 'move' };
}
// Blocks until the network drops a waiting record that has not been mined, or
// null when that is not known to be true: only where this network's nodes drop
// records at their expiry (`ctx.statementRuleHeight` known and reached), and
// from the expiry signed into the record, never from an assumed window.
export function blocksUntilDropped(ctx, waiting, tip){
  const rule = ctx.statementRuleHeight;
  if (rule == null || waiting == null || waiting.expiry == null || tip == null) return null;
  if (Number(tip) + 1 < Number(rule)) return null;
  return Math.max(0, Number(waiting.expiry) - Number(tip));
}

// The expiry height signed into a record transaction's statement
// (OP_RETURN "SEQREC" <record output> <expiry> <signature>), or null when it
// carries none or cannot be read.
const STATEMENT_PREFIX = '6a06' + '534551524543';
export function statementExpiryIn(hex){
  let outputs; try { outputs = parseTx(hex).outputs; } catch { return null; }
  for (const o of outputs){
    if (!o.script.startsWith(STATEMENT_PREFIX)) continue;
    const pushes = scriptPushes(o.script.slice(STATEMENT_PREFIX.length));
    if (!pushes || pushes.length !== 3 || pushes[2] == null || pushes[2].length !== 64) continue;
    const expiry = scriptNum(pushes[1]);
    if (expiry != null && expiry > 0) return expiry;
  }
  return null;
}
// The data pushed by a script made only of pushes (an OP_n reads as its number's
// minimal encoding), or null when it holds anything else.
function scriptPushes(hex){
  const b = hexBytes(hex), out = [];
  let i = 0;
  while (i < b.length){
    const op = b[i++];
    if (op === 0x00) out.push(new Uint8Array(0));
    else if (op >= 0x01 && op <= 0x4b){ if (i + op > b.length) return null; out.push(b.slice(i, i + op)); i += op; }
    else if (op === 0x4c){ const n = b[i++]; if (n == null || i + n > b.length) return null; out.push(b.slice(i, i + n)); i += n; }
    else if (op >= 0x51 && op <= 0x60) out.push(Uint8Array.of(op - 0x50));
    else return null;
  }
  return out;
}
// A script number (little-endian, sign in the top bit of its last byte), up to four bytes.
function scriptNum(bytes){
  if (!bytes || bytes.length > 4) return null;
  if (!bytes.length) return 0;
  let v = 0;
  for (let k = bytes.length - 1; k >= 0; k--) v = v * 256 + (k === bytes.length - 1 ? bytes[k] & 0x7f : bytes[k]);
  return (bytes[bytes.length - 1] & 0x80) ? -v : v;
}

// ---------------------------------------------------------------- moving and leaving

function spendRecipe(ctx, deleg, tip){
  return {
    mnemonic: ctx.mnemonic(),
    recordTxid: deleg.txid, recordVout: deleg.vout,
    recordValue: deleg.atoms.toString(),
    currentSigner: deleg.signer,
    locktime: tip,
    tipHeight: tip,
    ...(ctx.recordsV2Height != null ? { recordsV2Height: ctx.recordsV2Height } : {}),
  };
}

// The record a step was planned on is still the live one, unchanged.
const sameRecord = (plan, deleg) => !!deleg && !!deleg.confirmed && deleg.txid === plan.record.txid
  && Number(deleg.vout) === Number(plan.record.vout) && BigInt(deleg.atoms) === plan.record.atoms;
const recordOf = (deleg) => ({ txid: deleg.txid, vout: Number(deleg.vout), atoms: BigInt(deleg.atoms), signer: deleg.signer });

// Re-point the record at another pool: one transaction spending the old record
// and creating the new one. Consensus allows one live record per staking key,
// so two separate transactions could be mined in an order a block refuses.
// Planned without signing: the fee is priced at the shared size (VBYTES.move),
// the most it can be, and is what the move pays, so the review's "kept with the
// pool" is what is kept. A move that would leave the record unable to pay for
// the next one is refused before anything is signed.
export function planMove(ctx, deleg, target){
  requireRates(ctx);
  target = String(target || '').trim().toLowerCase();
  if (deleg.signer === target) throw new Error('you are already delegating to that pool');
  if (!deleg.confirmed) throw new Error('your last delegation change has not confirmed yet; wait for it');
  const fee = moveFee(ctx), kept = BigInt(deleg.atoms) - fee;
  if (kept < minRecordAtoms(ctx)) refuseUnaffordableMove();
  return { kind: 'move', record: recordOf(deleg), target, fee, kept };
}
// The planned move, signed now, on the record it was planned on.
export async function executeMove(ctx, plan, deleg){
  requireRates(ctx);
  if (!sameRecord(plan, deleg)) stepChanged('record');
  await checkGenesis(ctx);
  // The new record carries a statement made at the tip it is built against.
  const built = await signedForNextBlock(ctx, (tip) => ctx.lwk.buildDelegationSpendTx(
    { ...spendRecipe(ctx, deleg, tip), rotateTo: plan.target, feeAtoms: plan.fee.toString(),
      expiryHeight: statementExpiry(ctx, tip) }, ctx.network));
  noStatementRefused(built);
  const vsize = measuredVsize(ctx, built.rawHex);
  if (plan.fee < floorFeeAtoms(ctx, vsize)) stepChanged('fee');
  return { ...built, feeAtoms: plan.fee, vsize };
}
export async function buildMove(ctx, deleg, target){
  return executeMove(ctx, planMove(ctx, deleg, target), deleg);
}

// Reclaim the record to `address` (an unblinded address of the wallet). The
// review shows the fee at the shared size (VBYTES.leave), or what the record
// holds above the coin that comes back when that is less, never under the
// network's minimum; on Confirm it pays the fee for the size built, which is
// at most that.
export function planLeave(ctx, deleg){
  requireRates(ctx);
  if (!deleg.confirmed) throw new Error('your last delegation change has not confirmed yet; wait for it');
  const atoms = BigInt(deleg.atoms);
  const cap = atoms - returnFloorAtoms(ctx);           // the most the fee may take
  if (cap < floorFeeAtoms(ctx, VBYTES.leave)) refuseUnaffordableLeave();
  const estimate = feeFor(ctx, 'leave');
  const fee = estimate < cap ? estimate : cap;
  return { kind: 'leave', record: recordOf(deleg), fee, back: atoms - fee };
}
export async function executeLeave(ctx, plan, deleg, address){
  requireRates(ctx);
  if (!sameRecord(plan, deleg)) stepChanged('record');
  const cap = plan.record.atoms - returnFloorAtoms(ctx);
  return feeAtMostShown(ctx, plan.fee < cap ? plan.fee : cap, (fee) => signedForNextBlock(ctx, (tip) =>
    ctx.lwk.buildDelegationSpendTx({ ...spendRecipe(ctx, deleg, tip), reclaimAddress: address, feeAtoms: fee.toString() }, ctx.network)),
    (floor) => floor > cap);
}
export async function buildLeave(ctx, deleg, address){
  return executeLeave(ctx, planLeave(ctx, deleg), deleg, address);
}

// Joins of this wallet still waiting for the network, other than `except`: the
// unconfirmed transactions in the staking key's history that create a record of
// its key. A leave says so before it is signed, since such a join, once the
// record left is gone, puts the wallet in its pool. Any lookup that does not
// answer throws.
export async function waitingRecords(ctx, { except } = {}){
  const mine = ctx.stakerPublicKey(), spk = ctx.stakerScript();
  const txs = (await json(ctx, `/scripthash/${await explorerScriptHash(spk)}/txs`)) || [];
  const out = [];
  for (const t of txs){
    if ((t.status && t.status.confirmed) || t.txid === except) continue;
    if (!(t.vin || []).some(v => !v.is_coinbase && v.prevout && v.prevout.scriptpubkey === spk)) continue;
    const hex = await text(ctx, `/tx/${t.txid}/hex`);
    for (const f of ctx.lwk.findDelegationRecords(hex, mine) || [])
      out.push({ txid: t.txid, vout: f.vout, signer: f.signer, atoms: BigInt(f.value), expiry: statementExpiryIn(hex), kind: 'join' });
  }
  return out;
}

// ---------------------------------------------------------------- unbonding

// Where a bonded stake stands, read from the chain each time (never sticky: a
// Bitcoin reorg can take any of it back). `entry` is one of the wallet's
// stored stakes ({ pubkey, csv, atoms, txid, time, unbond?, claim? }).
//
//   state: 'unknown'      the bond is not on chain nor in the mempool
//          'pending'      the bond is not confirmed yet
//          'bonded'       locked until block `maturesAt`
//          'unbondable'   its lock has passed: it can be unbonded
//          'unbonding'    unbonded; claimable once the chain tip is anchored at
//                         Bitcoin block `claimableAt` (null while the unbond is
//                         unconfirmed or its anchor unread)
//          'claimable'    the unbonding output can be claimed
//          'claiming'     the claim is broadcast, not yet confirmed
//          'claimed'      the claim is confirmed: the coins are back in the wallet
//          'left'         the stake was spent some other way
export async function stakeState(ctx, entry, tip){
  const tx = await json(ctx, `/tx/${entry.txid}`);
  if (!tx) return { state: 'unknown' };
  const script = ctx.lwk.sequentiaStakeScript(entry.pubkey, entry.csv);
  const vout = (tx.vout || []).findIndex(o => o.scriptpubkey === script);
  if (vout < 0) return { state: 'unknown' };
  const value = String(tx.vout[vout].value);
  const stake = { txid: entry.txid, vout, value, script };
  if (!tx.status || !tx.status.confirmed) return { state: 'pending', stake };

  const spent = await json(ctx, `/tx/${entry.txid}/outspend/${vout}`);
  if (!spent || !spent.spent){
    if (isTimeCsv(entry.csv)){
      // A time lock (BIP68): a spend is valid in the next block once the
      // tip's median time is at least the median time of the block before
      // the bond's, plus the lock.
      const bondBlock = await json(ctx, `/block/${tx.status.block_hash}`);
      const before = bondBlock && bondBlock.previousblockhash ? await json(ctx, `/block/${bondBlock.previousblockhash}`) : null;
      const tipHash = await text(ctx, '/blocks/tip/hash');
      const tipBlock = await json(ctx, `/block/${tipHash}`);
      if (!before || before.mediantime == null || !tipBlock || tipBlock.mediantime == null) return { state: 'bonded', stake, maturesAtTime: null };
      const maturesAtTime = Number(before.mediantime) + csvSeconds(entry.csv);
      return { state: Number(tipBlock.mediantime) >= maturesAtTime ? 'unbondable' : 'bonded', stake, maturesAtTime, tipTime: Number(tipBlock.mediantime) };
    }
    // A spend locked to the bond's relative height enters a block at least
    // `csv` blocks after the bond's own.
    const maturesAt = tx.status.block_height + Number(entry.csv);
    return { state: tip + 1 >= maturesAt ? 'unbondable' : 'bonded', stake, maturesAt };
  }

  const unbondScript = ctx.lwk.sequentiaUnbondScript(entry.pubkey);
  const ub = await json(ctx, `/tx/${spent.txid}`);
  if (!ub) return { state: 'unbonding', stake, claimableAt: null };
  const out0 = (ub.vout || [])[0];
  if (!out0 || out0.scriptpubkey !== unbondScript) return { state: 'left', stake, spender: spent.txid };
  const unbonding = { txid: spent.txid, vout: 0, value: String(out0.value) };
  if (!ub.status || !ub.status.confirmed) return { state: 'unbonding', stake, unbonding, claimableAt: null };

  const claimed = await json(ctx, `/tx/${spent.txid}/outspend/0`);
  if (claimed && claimed.spent){
    const confirmed = !!(claimed.status && claimed.status.confirmed);
    return { state: confirmed ? 'claimed' : 'claiming', stake, unbonding, claim: claimed.txid };
  }
  // The claim is valid once the anchor it is judged against is at least the
  // unbond's own anchor plus the depth. The node judges a claim in its mempool
  // against the tip's anchor, and a block against its own, so the tip's
  // anchor is the one to wait for: Bitcoin's own tip runs a little ahead.
  let anchor = null, spendAnchor = null;
  try { anchor = await ctx.anchorHeightOf(ub.status.block_hash); } catch {}
  try { spendAnchor = await ctx.spendAnchorHeight(); } catch {}
  if (anchor == null || !(anchor >= 0)) return { state: 'unbonding', stake, unbonding, claimableAt: null };
  const claimableAt = Number(anchor) + Number(ctx.unbondDepth);
  const ready = spendAnchor != null && Number(spendAnchor) >= claimableAt;
  return { state: ready ? 'claimable' : 'unbonding', stake, unbonding, claimableAt, spendAnchor };
}

// Unbonding, step 1: the stake into its unbonding output. The fee comes out of
// the stake and may not exceed the chain's cap of 1% of it. Planned at the
// shared size (VBYTES.unbond); on Confirm it pays the fee for the size built,
// never more than shown.
const sameStake = (plan, s) => !!s && !!s.stake && s.stake.txid === plan.stake.txid && Number(s.stake.vout) === Number(plan.stake.vout);
export function planUnbond(ctx, s){
  requireRates(ctx);
  if (s.state !== 'unbondable') throw new Error('this stake cannot be unbonded yet');
  let fee = feeFor(ctx, 'unbond');
  const cap = BigInt(ctx.lwk.unbondFeeCap(s.stake.value));
  if (fee > cap) fee = cap;
  return { kind: 'unbond', stake: { txid: s.stake.txid, vout: Number(s.stake.vout) }, amount: BigInt(s.stake.value), fee };
}
export async function executeUnbond(ctx, plan, s){
  requireRates(ctx);
  if (!s || s.state !== 'unbondable' || !sameStake(plan, s)) stepChanged('stake');
  return feeAtMostShown(ctx, plan.fee, (fee) => signedForNextBlock(ctx, (tip) => ctx.lwk.buildUnbondTx({
    mnemonic: ctx.mnemonic(),
    stakes: [{ txid: s.stake.txid, vout: s.stake.vout, value: s.stake.value, script: s.stake.script }],
    feeAtoms: fee.toString(),
    locktime: tip, tipHeight: tip,
    ...(ctx.recordsV2Height != null ? { recordsV2Height: ctx.recordsV2Height } : {}),
  }, ctx.network)));
}
export async function buildUnbond(ctx, s){
  return executeUnbond(ctx, planUnbond(ctx, s), s);
}

// Unbonding, step 2: the unbonding output to `address`, an unblinded address
// of the wallet. Planned and paid as the unbond is.
export function planClaim(ctx, s){
  requireRates(ctx);
  if (s.state !== 'claimable') throw new Error('this stake cannot be claimed yet');
  const fee = feeFor(ctx, 'claim');
  return { kind: 'claim', unbonding: { txid: s.unbonding.txid, vout: Number(s.unbonding.vout) },
           amount: BigInt(s.unbonding.value), fee, back: BigInt(s.unbonding.value) - fee };
}
export async function executeClaim(ctx, plan, s, address){
  requireRates(ctx);
  if (!s || s.state !== 'claimable' || !s.unbonding || s.unbonding.txid !== plan.unbonding.txid
      || Number(s.unbonding.vout) !== plan.unbonding.vout) stepChanged('stake');
  return feeAtMostShown(ctx, plan.fee, (fee) => signedForNextBlock(ctx, (tip) => ctx.lwk.buildUnbondClaimTx({
    mnemonic: ctx.mnemonic(),
    unbonding: [s.unbonding],
    address,
    feeAtoms: fee.toString(),
    locktime: tip, tipHeight: tip,
    ...(ctx.recordsV2Height != null ? { recordsV2Height: ctx.recordsV2Height } : {}),
  }, ctx.network)));
}
export async function buildClaim(ctx, s, address){
  return executeClaim(ctx, planClaim(ctx, s), s, address);
}

// Record a built unbond or claim on its stake entry, then broadcast it. The
// coins never leave the staking key's scripts until the claim pays the wallet,
// so what is stored is a note for the page, not reclaim material: the state is
// always re-read from the chain.
export async function broadcastStep(ctx, entryTxid, step, built){
  const stakes = readStore(ctx, ctx.stakesKey, []);
  const e = stakes.find(x => x.txid === entryTxid);
  if (e){ e[step] = { txid: built.txid, time: now(ctx) }; writeStore(ctx, ctx.stakesKey, stakes); }
  return ctx.broadcast(built.rawHex);
}

export const __test__ = { recordsFromKeyHistory, spendRecipe, buildCreate };
