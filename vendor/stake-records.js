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
//    `STATEMENT_BLOCKS` past the tip. A record transaction not mined by then is
//    refused for good, so a stored join is rebuilt with a fresh statement
//    rather than sent again once its expiry is near (resumeJoin). No explorer
//    says whether the rule is active yet; a statement is not read before it
//    is, so the wallet always signs one.
//
// Each fee is the built transaction's own size at the wallet's rate: it is
// built once at an estimate (VBYTES), measured (measuredVsize), and built again at
// the measured size when the estimate was short (at most twice).
//
// Since the record's transaction spends the staking key's coin and not the
// wallet's, the wallet's own history never contains it. Records are found
// through the staking key's P2WPKH history, through the explorer's unspent
// outputs at the record script for every known pool, through the join this
// browser has in flight, and, for a record paid for by wallet coins before the
// chain required the staking key's coin, through the wallet's own history.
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
//   signAuthorization(pubkey, atoms)
//                       -> { hex, txid }: the wallet's own PSET paying `atoms`
//                          of the Sequence token to the key's P2WPKH, signed
//                          and finalized, NOT broadcast
//   tipHeight()         -> the chain tip, 0 when it cannot be read
//   statementBlocks     optional: how many blocks past the tip a statement
//                       stays valid (default STATEMENT_BLOCKS)
//   rebuildMargin       optional: blocks before its expiry from which a stored
//                       join is rebuilt rather than sent again (REBUILD_MARGIN)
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

export const PENDING_JOIN_KEY = 'swk.sequentia.pendingDelegation';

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
// a fee; the fee paid is then set from the size of the transaction as built
// (feeAtMeasuredSize). Unbond (259) and claim (235) pay their estimate, rounded
// up for the spread of signature lengths.
export const VBYTES = Object.freeze({ create: 370, move: 413, leave: 235, unbond: 270, claim: 250 });

// A statement is valid for this many blocks past the tip it was made at, the
// node wallet's own default (-posauthexpiry).
export const STATEMENT_BLOCKS = 144;
// A stored join whose statement expires within this many blocks is rebuilt
// rather than sent again: it could be mined, but likely not in time.
export const REBUILD_MARGIN = 6;
// Added to a measured size before its fee is set: a rebuilt transaction's
// signature can be a byte longer than the one measured.
const SIZE_MARGIN = 1;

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
export const MOVE_UNAFFORDABLE = 'Moving now would leave too little with this pool to pay for leaving it later. '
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
function refuseUnaffordableLeave(){ const e = new Error(LEAVE_UNAFFORDABLE); e.code = 'leave-unaffordable'; throw e; }

// A stored join is rebuilt or sent again only within this long of the click
// that made it. Older, it is retired: its coin, if its payment was mined, is
// shown as waiting and finished by a fresh Join.
export const JOIN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
function refuseUnaffordableMove(){ const e = new Error(MOVE_UNAFFORDABLE); e.code = 'move-unaffordable'; throw e; }

// How long a transaction this wallet broadcast may be unknown to the explorer
// before the wallet stops waiting for it (it was never relayed, or was evicted).
export const GRACE_MS = 10 * 60 * 1000;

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
  for (let k = 0; k < nIn; k++){
    skip(32); need(4);
    const n = (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
    i += 4;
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
  return { vsize: Math.ceil((stripped * 3 + b.length) / 4), outputs };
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

// Build with the estimate for `kind`, measure what was built, and build again
// at the measured size when the estimate paid less than the wallet's rate on
// it (at most twice). `build(fee)` answers the built transaction ({ rawHex, ... }). Answers it
// with `feeAtoms` and `vsize` added.
export async function feeAtMeasuredSize(ctx, kind, build, { least } = {}){
  // The estimate, then up to two builds at a measured size; a third that is
  // still short is refused before anything is sent. `least(vsize)`, when
  // given, is a fee the transaction must pay whatever the rate (to replace one
  // waiting in the mempool).
  const atLeast = (fee, vsize) => { const l = least ? least(vsize) : 0n; return fee > l ? fee : l; };
  let fee = atLeast(feeFor(ctx, kind), VBYTES[kind]);
  for (let attempt = 0; attempt < 3; attempt++){
    const built = await build(fee);
    const vsize = measuredVsize(ctx, built.rawHex);
    const due = atLeast(feeForSize(ctx, vsize + SIZE_MARGIN), vsize + SIZE_MARGIN);
    if (fee >= due) return { ...built, feeAtoms: fee, vsize };
    fee = due;
  }
  throw new Error('could not settle the fee of a staking transaction; try again');
}

// ---------------------------------------------------------------- statements

const statementBlocks = (ctx) => Number(ctx.statementBlocks ?? STATEMENT_BLOCKS);
const rebuildMargin = (ctx) => Number(ctx.rebuildMargin ?? REBUILD_MARGIN);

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
      && typeof lwk.stakeRecordSigning === 'function';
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

  // The join in flight in this browser, before any explorer has indexed it.
  const pending = readStore(ctx, PENDING_JOIN_KEY, null);
  if (pending && pending.createHex){
    try {
      for (const f of ctx.lwk.findDelegationRecords(pending.createHex, mine) || [])
        add({ txid: pending.createTxid, vout: f.vout, signer: f.signer, atoms: BigInt(f.value), height: null, join: true });
    } catch {}
  }

  try { for (const c of await recordsFromKeyHistory(ctx, mine, strict)) add(c); }
  catch (e) { if (strict) throw e; /* an unreadable history must not stop the probe below */ }

  // A record paid for by the wallet's own coins, as records were made before
  // the chain required the staking key's coin. It stays live until moved or
  // reclaimed, so it is looked for whatever pool it names.
  try {
    for (const t of (ctx.walletTxs ? ctx.walletTxs() : [])) {
      let found; try { found = ctx.lwk.findDelegationRecords(t.hex, mine); } catch (e) { if (strict) throw e; continue; }
      for (const f of found || [])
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
  const retired = readStore(ctx, RETIRED_JOIN_KEY, null);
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
          if (j.txid && seen.size < 64){
            let found = [];
            try { found = ctx.lwk.findDelegationRecords(await text(ctx, `/tx/${j.txid}/hex`), mine) || []; }
            catch (e) { if (strict) throw e; }
            for (const f of found)
              candidates.unshift({ txid: j.txid, vout: f.vout, signer: f.signer, atoms: BigInt(f.value), height: null });
          }
          continue;
        }
      }
      const st = await json(ctx, `/tx/${c.txid}/status`);
      if (!st) continue;                            // not on chain nor in the mempool
      c.confirmed = !!st.confirmed;
      // A retired join's record, still waiting in the mempool, is not this
      // wallet's delegation: the next Join replaces it.
      if (!c.confirmed && retired && c.txid === retired.replaces) continue;
      // A join still in the mempool beside a confirmed live record of this key
      // can never be mined (one live record per key; a join spends no record):
      // another page or device joined first, and the confirmed one is in force.
      if (!c.confirmed && c.join){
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

// The two locks a Sequentia wallet bonds with, both the network's shortest: a
// height-based CSV of 43,200 blocks (this wallet and the extension), which
// consensus counts in 30-second slots, and a time-based CSV of 2,532 units of
// 512 seconds (Ambra), ceil(43,200 × 30 / 512). A stake of this wallet's key
// under either is found, shown and unbonded here, whichever wallet made it.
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
  if (record < minRecordAtoms(ctx)) throw new Error('what this join would put with the pool could not pay for leaving it; nothing was sent');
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

// Coins at the wallet's own staking key, on its P2WPKH, that this wallet paid
// there itself and no record spent: a join whose two steps this browser no
// longer remembers (it was interrupted, then the browser's storage was cleared,
// or the phrase was opened elsewhere, or another browser joined first). A coin
// counts only when a transaction this wallet sent made it (`walletTxs`, marked
// `outgoing`). The same script receives what others pay it: a pool's payouts,
// a block reward, anyone's payment. Those are never a join's coin; they stay
// what the rewards list says they are. Answers [{ txid, vout, atoms,
// confirmed }], largest first.
export async function findKeyCoins(ctx){
  let spk; try { spk = ctx.stakerScript(); } catch { return []; }
  const sent = new Set((ctx.walletTxs ? ctx.walletTxs() : []).filter(t => t.outgoing).map(t => t.txid));
  if (!sent.size) return [];
  const policy = String(ctx.network.policyAsset()).toLowerCase();
  const utxos = (await json(ctx, `/scripthash/${await explorerScriptHash(spk)}/utxo`)) || [];
  const out = [];
  for (const u of utxos){
    if (!sent.has(u.txid)) continue;
    if (u.value == null || (u.asset && String(u.asset).toLowerCase() !== policy)) continue;
    out.push({ txid: u.txid, vout: u.vout, atoms: BigInt(u.value), confirmed: !!(u.status && u.status.confirmed) });
  }
  return out.sort((a, b) => (b.atoms > a.atoms ? 1 : b.atoms < a.atoms ? -1 : 0));
}

// The key coin a join should spend: the largest of findKeyCoins that still
// leaves the record enough to pay for its next step once the join's fee is
// taken. Null when none does: the join then pays as usual, and a smaller coin
// is left where it is.
export async function joinableKeyCoins(ctx){
  const need = minRecordAtoms(ctx) + feeFor(ctx, 'create');
  const coins = (await findKeyCoins(ctx)).filter(c => c.atoms >= need);
  // A retired join's coin, still spent by its waiting record: a Join replaces
  // that record from it, paying the old record's fee and the node's increment.
  const r = readStore(ctx, RETIRED_JOIN_KEY, null);
  if (r){
    const os = await json(ctx, `/tx/${r.txid}/outspend/${r.vout}`);
    if (os && os.spent && os.txid === r.replaces && !(os.status && os.status.confirmed)){
      const replacesFee = BigInt(r.replacesFee || 0);
      const fee = feeFor(ctx, 'create'), bump = replacesFee + floorFeeAtoms(ctx, VBYTES.create);
      if (BigInt(r.atoms) >= minRecordAtoms(ctx) + (fee > bump ? fee : bump))
        coins.unshift({ txid: r.txid, vout: Number(r.vout), atoms: BigInt(r.atoms), confirmed: true, replaces: r.replaces, replacesFee });
    } else writeStore(ctx, RETIRED_JOIN_KEY, null);  // spent for good, or free again (then found above)
  }
  return coins;
}
// Every coin this wallet paid to its staking key and no record spent, with
// `joinable` set on those the next join can be finished from: what the page
// counts in the balance and shows, whether or not a membership is live.
export async function keptKeyCoins(ctx){
  const key = (c) => c.txid + ':' + c.vout;
  const all = await findKeyCoins(ctx), joinable = await joinableKeyCoins(ctx);
  const can = new Set(joinable.map(key));
  const out = all.map((c) => ({ ...c, joinable: can.has(key(c)) }));
  for (const c of joinable) if (!all.some((a) => key(a) === key(c))) out.push({ ...c, joinable: true });
  return out;
}
export async function joinableKeyCoin(ctx){
  return (await joinableKeyCoins(ctx))[0] || null;
}

// Build both transactions of a join, broadcasting nothing: the payment from
// the wallet to its own staking key, and the record's transaction spending it.
// With `keyCoin` (from joinableKeyCoin), that coin is spent and nothing is paid.
export async function prepareJoin(ctx, target, { keyCoin } = {}){
  target = String(target || '').trim().toLowerCase();
  if (!/^0[23][0-9a-f]{64}$/.test(target)) throw new Error('pick a pool above, or paste its 66-character signer key');
  const controller = ctx.stakerPublicKey();
  if (target === controller) throw new Error('that is your own staking key; delegating to yourself is what already happens with no pool at all');
  await checkGenesis(ctx);
  const tip = await chainTip(ctx);
  if (keyCoin){
    const coinTxHex = await text(ctx, `/tx/${keyCoin.txid}/hex`);
    // Replacing a waiting record of the same coin: more than its fee, by the
    // node's incremental relay fee on this transaction's size.
    const least = keyCoin.replaces ? (v) => BigInt(keyCoin.replacesFee || 0) + floorFeeAtoms(ctx, v) : undefined;
    const create = await feeAtMeasuredSize(ctx, 'create', (fee) =>
      buildCreate(ctx, { coinTxHex, coinVout: keyCoin.vout, coinAtoms: keyCoin.atoms, signer: target, tip, fee }), { least });
    return { signer: target, authHex: coinTxHex, authTxid: keyCoin.txid, authFee: null, coinVout: keyCoin.vout,
             coinAtoms: keyCoin.atoms, keyCoin: true, replaces: keyCoin.replaces ?? null,
             createHex: create.rawHex, createTxid: create.txid, recordAtoms: BigInt(create.recordValue),
             createFee: create.feeAtoms, createVsize: create.vsize, expiry: create.expiryHeight };
  }
  let auth = null;
  const recordAtoms = joinRecordAtoms(ctx);
  const create = await feeAtMeasuredSize(ctx, 'create', async (fee) => {
    // Exactly the record and its fee, so the record's transaction has no change.
    auth = await ctx.signAuthorization(controller, recordAtoms + fee);
    return buildCreate(ctx, { coinTxHex: auth.hex, coinAtoms: recordAtoms + fee, signer: target, tip, fee });
  });
  return { signer: target, authHex: auth.hex, authTxid: auth.txid, authFee: auth.fee ?? null,
           coinAtoms: recordAtoms + create.feeAtoms, keyCoin: false,
           createHex: create.rawHex, createTxid: create.txid, recordAtoms,
           createFee: create.feeAtoms, createVsize: create.vsize, expiry: create.expiryHeight };
}

export const JOIN_IN_FLIGHT = 'Another page of this wallet is joining a pool. Nothing was sent from this one.';
// A join retired while its record still waited in the mempool: its coin, the
// record spending it and that record's fee. The next Join from this browser
// replaces that record from the same coin (paying more than it, by the node's
// replacement rule); until then the record is not shown as a delegation.
export const RETIRED_JOIN_KEY = 'swk.sequentia.retiredJoin';
// The explicit fee a transaction pays (its output with an empty script).
function feeOf(hex){
  try { return parseTx(hex).outputs.filter(o => o.script === '' && o.value != null).reduce((t, o) => t + o.value, 0n); }
  catch { return 0n; }
}
export const JOIN_PENDING = 'An earlier join of this wallet is still being finished. Nothing was sent; try again in a few minutes.';
// A join may take the place of the stored one when it spends the same coin: the
// stored one's record was never mined, and this one finishes it.
const sameCoin = (held, p) => !!p.keyCoin && held.authTxid === p.authTxid
  && (held.coinVout == null || Number(held.coinVout) === Number(p.coinVout));
export const JOIN_LOCK = 'swk.sequentia.join';
// Run `fn` while holding the lock every page of this wallet's origin shares
// (`ctx.locks`, the Web Locks API), so two pages never prepare and send a join
// at once. Busy: refused at once rather than queued, since the other page's
// join changes what this one should do. Without the API, `fn` runs as is and
// commitJoin's compare is what remains.
export async function joinLocked(ctx, fn){
  if (!ctx.locks || typeof ctx.locks.request !== 'function') return fn();
  return ctx.locks.request(JOIN_LOCK, { ifAvailable: true }, async (lock) => {
    if (!lock){ const e = new Error(JOIN_IN_FLIGHT); e.code = 'join-in-flight'; throw e; }
    return fn();
  });
}

export const ALREADY_IN_POOL = 'This wallet joined a pool from another page or device a moment ago. Nothing was sent from here.';
// Send a prepared join only if it is still the one to send: under the shared
// lock, with no other join stored (one spending the same coin is replaced) and
// no delegation live on a complete read (a read that fails is an error, never
// "none").
export async function commitJoinOnce(ctx, p){
  return joinLocked(ctx, async () => {
    const held = readStore(ctx, PENDING_JOIN_KEY, null);
    if (held && held.createTxid !== p.createTxid && !sameCoin(held, p)){ const e = new Error(JOIN_PENDING); e.code = 'join-pending'; throw e; }
    if ((!held || held.createTxid !== p.createTxid) && await findDelegation(ctx, { strict: true })){ const e = new Error(ALREADY_IN_POOL); e.code = 'already-in-pool'; throw e; }
    return commitJoin(ctx, p);
  });
}

// Persist both, then broadcast both. The payment leaves a coin at the staking
// key's P2WPKH, which this wallet's coin scan does not watch; with both
// transactions stored first, a crash or a closed tab between the two
// broadcasts is finished by resumeJoin on the next load instead of leaving
// that coin where nothing looks.
export async function commitJoin(ctx, p){
  // Another join may have been stored since this one was prepared: then this
  // one is not sent (its payment would be a second one), unless it spends the
  // same coin and so takes that join's place. Pages that share `ctx.locks`
  // (joinLocked) take turns at this point.
  const held = readStore(ctx, PENDING_JOIN_KEY, null);
  if (held && held.createTxid !== p.createTxid && !sameCoin(held, p)){
    const e = new Error(JOIN_PENDING); e.code = 'join-pending'; throw e;
  }
  writeStore(ctx, PENDING_JOIN_KEY, { signer: p.signer, authHex: p.authHex, authTxid: p.authTxid,
                                      coinVout: p.coinVout ?? null, coinAtoms: String(p.coinAtoms),
                                      createHex: p.createHex, createTxid: p.createTxid,
                                      expiry: p.expiry, time: now(ctx) });
  const authTxid = p.keyCoin ? p.authTxid : await ctx.broadcast(p.authHex);
  const createTxid = await ctx.broadcast(p.createHex);
  if (p.replaces) writeStore(ctx, RETIRED_JOIN_KEY, null);  // its waiting record is replaced
  return { authTxid, createTxid };
}

// The coin a stored join's record spends: its output index and value, read
// from the payment when the join was stored without them.
function storedCoin(ctx, p){
  if (p.coinAtoms != null && p.coinVout != null) return { vout: Number(p.coinVout), atoms: BigInt(p.coinAtoms) };
  const policy = String(ctx.network.policyAsset()).toLowerCase();
  const spk = ctx.stakerScript();
  const outs = parseTx(p.authHex).outputs;
  const vout = outs.findIndex(o => o.script === spk && o.value != null && o.asset === policy);
  if (vout < 0) return { vout: null, atoms: null };
  return { vout, atoms: outs[vout].value };
}

// Whether a stored record transaction can still be mined in good time: the
// expiry signed into its statement is at least `rebuildMargin` blocks past the
// next block. One with no statement was made before records carried one, and
// is refused once the chain requires one. The expiry is read from the stored
// transaction itself, never from a number stored beside it.
export function statementFresh(ctx, p, tip){
  const expiry = statementExpiryIn(p.createHex);
  return expiry != null && Number(tip) + 1 + rebuildMargin(ctx) <= expiry;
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

// Finish or retire the join this browser has in flight. Returns what it did:
//   'none'        nothing in flight
//   'confirmed'   the record is mined; the join is done
//   'waiting'     the record is waiting in a mempool
//   'rebroadcast' sent again as stored
//   'rebuilt'     its statement had expired or was about to (or it had none):
//                 the record was built again with a fresh one, stored, and sent
//   'superseded'  the coin it spends went into another record of this wallet,
//                 or another record of this wallet's key is live (checked
//                 before anything is sent): the coin, if paid, stays at the
//                 key for the next join
//   'retired'     clicked more than a day ago and not mined: nothing is sent;
//                 the coin, if paid, waits for a fresh Join (one still spent by
//                 a waiting record is replaced from the same coin)
//   'abandoned'   the payment can never be mined (its coins were spent
//                 elsewhere): nothing moved
export async function resumeJoin(ctx){
  const p = readStore(ctx, PENDING_JOIN_KEY, null);
  if (!p) return 'none';
  const created = await json(ctx, `/tx/${p.createTxid}/status`);
  if (created && created.confirmed){ writeStore(ctx, PENDING_JOIN_KEY, null); return 'confirmed'; }
  // Acted on only within a day of the click, even while its record waits in the
  // mempool (a record that has not been mined in a day is not going to be on
  // its own, without the rule's expiry). Retired, it is no longer shown as a
  // delegation, and its coin waits for a fresh Join, which replaces it.
  if (created && now(ctx) - (p.time || 0) > JOIN_MAX_AGE_MS){
    const coin = storedCoin(ctx, p);
    if (coin.vout != null && coin.atoms != null)
      writeStore(ctx, RETIRED_JOIN_KEY, { txid: p.authTxid, vout: coin.vout, atoms: String(coin.atoms), replaces: p.createTxid,
                                          replacesFee: String(feeOf(p.createHex)), time: now(ctx) });
    writeStore(ctx, PENDING_JOIN_KEY, null);
    return 'retired';
  }
  if (created){                                     // in the mempool
    // Beside a confirmed record of this key that is not this join's, it can
    // never be mined: another browser joined first. It leaves the mempool when
    // its statement expires; its coin is then at the key for the next join.
    let live = null; try { live = await findDelegation(ctx); } catch { live = null; }
    if (live && live.confirmed && live.txid !== p.createTxid){ writeStore(ctx, PENDING_JOIN_KEY, null); return 'superseded'; }
    return 'waiting';
  }
  // Nothing of a kept join is sent or rebuilt while another membership of this
  // key is live (joined meanwhile from another wallet of the phrase): it is
  // retired, and a payment already on the chain leaves its coin at the key,
  // shown and counted as waiting. A read that does not answer sends nothing.
  const live = await findDelegation(ctx, { strict: true });
  if (live && live.txid !== p.createTxid){ writeStore(ctx, PENDING_JOIN_KEY, null); return 'superseded'; }
  const authed = await json(ctx, `/tx/${p.authTxid}/status`);
  const coin = storedCoin(ctx, p);
  if (authed && coin.vout != null){
    const spent = await json(ctx, `/tx/${p.authTxid}/outspend/${coin.vout}`);
    if (spent && spent.spent && spent.txid !== p.createTxid){
      // Another record of this wallet spent it (built in another browser of
      // the same phrase, from the coin it found at the staking key).
      writeStore(ctx, PENDING_JOIN_KEY, null);
      return 'superseded';
    }
  }
  // Acted on only within a day of the click. Older, it is retired: nothing is
  // sent; a mined payment's coin is shown as waiting, for a fresh Join.
  if (now(ctx) - (p.time || 0) > JOIN_MAX_AGE_MS){ writeStore(ctx, PENDING_JOIN_KEY, null); return 'retired'; }
  const tip = await chainTip(ctx);
  let did = 'rebroadcast';
  if (!statementFresh(ctx, p, tip)){
    if (coin.atoms == null) throw new Error('the join in flight cannot be finished from what this browser kept; start it again');
    await checkGenesis(ctx);
    const create = await feeAtMeasuredSize(ctx, 'create', (fee) =>
      buildCreate(ctx, { coinTxHex: p.authHex, coinVout: coin.vout, coinAtoms: coin.atoms, signer: p.signer, tip, fee }));
    // Stored before it is sent, as the first one was.
    Object.assign(p, { createHex: create.rawHex, createTxid: create.txid, expiry: create.expiryHeight,
                       coinVout: coin.vout, coinAtoms: String(coin.atoms) });
    writeStore(ctx, PENDING_JOIN_KEY, p);
    did = 'rebuilt';
  }
  try {
    if (!authed) await ctx.broadcast(p.authHex);
    await ctx.broadcast(p.createHex);
    return did;
  } catch (e) {
    // Past the grace window and still refused: the payment's inputs went
    // elsewhere, so neither transaction can ever be mined. Nothing was lost.
    if (!authed && now(ctx) - (p.time || 0) > GRACE_MS){ writeStore(ctx, PENDING_JOIN_KEY, null); return 'abandoned'; }
    // Another record of this wallet's key is live (a join from another browser
    // got there first): this one can never be mined. Its coin stays at the
    // staking key, where findKeyCoins finds it for the next join.
    if (/bad-delegation-(exists|conflict)/.test(String(e && e.message || e))){ writeStore(ctx, PENDING_JOIN_KEY, null); return 'superseded'; }
    throw e;
  }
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

// Re-point the record at another pool: one transaction spending the old record
// and creating the new one. Consensus allows one live record per staking key,
// so two separate transactions could be mined in an order a block refuses.
export async function buildMove(ctx, deleg, target){
  target = String(target || '').trim().toLowerCase();
  if (deleg.signer === target) throw new Error('you are already delegating to that pool');
  if (!deleg.confirmed) throw new Error('your last delegation change has not confirmed yet; wait for it');
  // A move pays its fee out of the record and must leave it able to pay for the
  // next step: refused before anything is signed when it would not.
  if (BigInt(deleg.atoms) - moveFee(ctx) < minRecordAtoms(ctx)) refuseUnaffordableMove();
  await checkGenesis(ctx);
  // The new record carries a statement made at the tip it is built against.
  const built = await feeAtMeasuredSize(ctx, 'move', async (fee) => {
    const b = await signedForNextBlock(ctx, (tip) => ctx.lwk.buildDelegationSpendTx(
      { ...spendRecipe(ctx, deleg, tip), rotateTo: target, feeAtoms: fee.toString(),
        expiryHeight: statementExpiry(ctx, tip) }, ctx.network));
    noStatementRefused(b);
    return b;
  });
  if (BigInt(deleg.atoms) - BigInt(built.feeAtoms) < minRecordAtoms(ctx)) refuseUnaffordableMove();
  return built;
}

// Reclaim the record to `address` (an unblinded address of the wallet).
export async function buildLeave(ctx, deleg, address){
  if (!deleg.confirmed) throw new Error('your last delegation change has not confirmed yet; wait for it');
  const cap = BigInt(deleg.atoms) - returnFloorAtoms(ctx);  // the most the fee may take
  if (cap < floorFeeAtoms(ctx, VBYTES.leave)) refuseUnaffordableLeave();
  const estimate = feeFor(ctx, 'leave');
  let fee = estimate < cap ? estimate : cap;
  for (let attempt = 0; attempt < 3; attempt++){
    const built = await signedForNextBlock(ctx, (tip) => ctx.lwk.buildDelegationSpendTx(
      { ...spendRecipe(ctx, deleg, tip), reclaimAddress: address, feeAtoms: fee.toString() }, ctx.network));
    const vsize = measuredVsize(ctx, built.rawHex);
    const due = feeForSize(ctx, vsize + SIZE_MARGIN), least = floorFeeAtoms(ctx, vsize + SIZE_MARGIN);
    const want = due < cap ? due : cap;
    if (want < least) refuseUnaffordableLeave();
    // Paid at most a couple of vbytes over the rate: a rebuilt signature can be a byte longer or
    // shorter, so the size may not settle exactly.
    if (fee >= want && (fee - want <= feeForSize(ctx, 2) || fee === estimate)) return { ...built, feeAtoms: fee, vsize };
    fee = want;
  }
  throw new Error('could not settle the fee of a staking transaction; try again');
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
    for (const f of ctx.lwk.findDelegationRecords(await text(ctx, `/tx/${t.txid}/hex`), mine) || [])
      out.push({ txid: t.txid, vout: f.vout, signer: f.signer });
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
// the stake and may not exceed the chain's cap of 1% of it.
export async function buildUnbond(ctx, s){
  if (s.state !== 'unbondable') throw new Error('this stake cannot be unbonded yet');
  let fee = feeFor(ctx, 'unbond');
  const cap = BigInt(ctx.lwk.unbondFeeCap(s.stake.value));
  if (fee > cap) fee = cap;
  return signedForNextBlock(ctx, (tip) => ctx.lwk.buildUnbondTx({
    mnemonic: ctx.mnemonic(),
    stakes: [{ txid: s.stake.txid, vout: s.stake.vout, value: s.stake.value, script: s.stake.script }],
    feeAtoms: fee.toString(),
    locktime: tip, tipHeight: tip,
    ...(ctx.recordsV2Height != null ? { recordsV2Height: ctx.recordsV2Height } : {}),
  }, ctx.network));
}

// Unbonding, step 2: the unbonding output to `address`, an unblinded address
// of the wallet.
export async function buildClaim(ctx, s, address){
  if (s.state !== 'claimable') throw new Error('this stake cannot be claimed yet');
  const fee = feeFor(ctx, 'claim');
  return signedForNextBlock(ctx, (tip) => ctx.lwk.buildUnbondClaimTx({
    mnemonic: ctx.mnemonic(),
    unbonding: [s.unbonding],
    address,
    feeAtoms: fee.toString(),
    locktime: tip, tipHeight: tip,
    ...(ctx.recordsV2Height != null ? { recordsV2Height: ctx.recordsV2Height } : {}),
  }, ctx.network));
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

export const __test__ = { recordsFromKeyHistory, spendRecipe, storedCoin, buildCreate };
