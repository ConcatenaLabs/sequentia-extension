// Website provider staking delegation helpers (doc/PROVIDER.md).
//
// Kept free of the wasm engine so validation, state sanitization, approval copy,
// error-code allowlisting, and join/move/leave orchestration can be unit-tested
// directly against stubbed staking functions.

import { STAKE_WORDS, poolName } from '../vendor/stake-words.js';
import { STEP_WAITS } from '../vendor/stake-records.js';
import { delegationWarnings } from './staking-warnings.js';

const POOL_SIGNER_RE = /^0[23][0-9a-f]{64}$/;
const JOIN_ROWS = new Set([6, 7, 8, 9, 10]);
const SPEND_ROWS = new Set([3, 4]);
const REJOIN_ROWS = new Set([6, 7, 8, 9]);
const REJOIN_WORDS = { 6: 'joinLate', 7: 'joinPaid', 8: 'joinPayHeld', 9: 'joinUnseen' };
const VALID_STATES = new Set(['none', 'in-pool', 'waiting', 'leaving', 'unknown']);

// Documented provider error codes allowed across the extension/site boundary.
// Internal codes (not-now, step-changed, no-answer, not-family, join-short, etc.)
// are never forwarded to sites.
export const PUBLIC_ERROR_CODES = Object.freeze(new Set([
  'INVALID_PARAMS',
  'SELF_DELEGATION',
  'ALREADY_DELEGATED',
  'NOT_DELEGATED',
  'PENDING_DELEGATION',
  'STAKING_UNAVAILABLE',
  'STAKING_BUSY',
  'SEQDEX_UNAVAILABLE',
  'SEQDEX_MISMATCH',
  'SEQDEX_FAILED',
  'UNSUPPORTED_WALLET',
]));

export function publicErrorCode(err) {
  const code = err && err.code;
  return typeof code === 'string' && PUBLIC_ERROR_CODES.has(code) ? code : undefined;
}

export function makeCodedError(code, message) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

/// Single-flight mutex for site staking actions so concurrent requests fail
/// immediately with STAKING_BUSY rather than racing.
export function createStakingMutex() {
  let busy = false;
  return async function runExclusive(fn) {
    if (busy) {
      throw makeCodedError('STAKING_BUSY', 'STAKING_BUSY: another staking request is already in progress');
    }
    busy = true;
    try { return await fn(); }
    finally { busy = false; }
  };
}

/// Strictly validate a target pool signer public key: must be a 66-hex-char
/// compressed secp256k1 pubkey starting with 02 or 03, with no surrounding
/// whitespace or extra characters. Rejects with INVALID_PARAMS before any
/// wallet work.
export function validatePoolSigner(raw) {
  if (typeof raw !== 'string') {
    throw makeCodedError('INVALID_PARAMS', 'INVALID_PARAMS: signer must be a 66-hex compressed secp256k1 pubkey (02... or 03...)');
  }
  const normalized = raw.toLowerCase();
  if (!POOL_SIGNER_RE.test(normalized)) {
    throw makeCodedError('INVALID_PARAMS', 'INVALID_PARAMS: signer must be a 66-hex compressed secp256k1 pubkey (02... or 03...)');
  }
  return normalized;
}

function decimalAtoms(v) {
  if (typeof v === 'bigint') return v >= 0n ? v.toString() : '0';
  if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0) return String(v);
  if (typeof v === 'string' && /^\d+$/.test(v)) return v;
  return '0';
}

function inferRow(s) {
  if (Number.isInteger(s.row)) return s.row;
  switch (s.state) {
    case 'none': return 10;
    case 'rejoin': return 6;
    case 'in-pool': return 4;
    case 'leaving': return 2;
    case 'waiting': return 5;
    default: return 1;
  }
}

function pendingNoticeFor(s, row, state, poolSigner) {
  if (row === 1 || state === 'unknown') {
    return STAKE_WORDS.couldNotRead;
  }
  if (row === 2) {
    const kind = (s.waiting && s.waiting.kind) || (state === 'leaving' ? 'leave' : 'move');
    const who = (s.waiting && s.waiting.signer) || poolSigner || '';
    return STAKE_WORDS.stepHeld(kind, poolName(who));
  }
  if (row === 3) {
    const kind = (s.waiting && s.waiting.kind) || 'move';
    return STAKE_WORDS.stepUnseen(kind) + ' ' + STAKE_WORDS.stepAgain;
  }
  if (row === 5) {
    return STAKE_WORDS.joinHeld(poolName((s.waiting && s.waiting.signer) || ''));
  }
  if (REJOIN_WORDS[row]) {
    return STAKE_WORDS[REJOIN_WORDS[row]];
  }
  if (typeof s.answer === 'string' && s.answer) {
    return s.answer;
  }
  return null;
}

function poolDisplayLabel(signer, board) {
  const short = poolName(signer);
  const entry = board && Array.isArray(board.pools)
    ? board.pools.find((p) => p && String(p.signer || '').toLowerCase() === String(signer || '').toLowerCase())
    : null;
  if (entry && typeof entry.name === 'string' && entry.name.trim()) {
    return entry.name.trim() + ' (' + short + ')';
  }
  return short;
}

/// Sanitize staking state, staker key, and liquid tSEQ balance into the clean
/// plain object returned by getDelegationState(). Contains no private keys,
/// mnemonics, descriptors, or internal fields.
export function formatDelegationState({ stakerPubkey = null, stakingState = null, stakedAtoms = '0', liquidTseqAtoms = '0' } = {}) {
  const s = stakingState && typeof stakingState === 'object' ? stakingState : { state: 'unknown', row: 1 };
  const row = inferRow(s);
  const rawState = s.state === 'rejoin' ? 'none' : s.state;
  const state = VALID_STATES.has(rawState) ? rawState : 'unknown';

  let poolSigner = null;
  if (state === 'in-pool') {
    poolSigner = (s.record && typeof s.record.signer === 'string' && s.record.signer) || null;
  } else if (state === 'leaving') {
    poolSigner = (s.record && typeof s.record.signer === 'string' && s.record.signer)
      || (s.waiting && typeof s.waiting.signer === 'string' && s.waiting.signer) || null;
  } else if (state === 'waiting') {
    poolSigner = (s.waiting && typeof s.waiting.signer === 'string' && s.waiting.signer)
      || (s.record && typeof s.record.signer === 'string' && s.record.signer) || null;
  }

  let recordAtoms = '0';
  if (s.record && s.record.atoms != null) {
    recordAtoms = decimalAtoms(s.record.atoms);
  } else if (s.waiting && s.waiting.atoms != null && !s.waiting.unseen) {
    recordAtoms = decimalAtoms(s.waiting.atoms);
  }

  let recordTxid = null;
  if (s.record && typeof s.record.txid === 'string' && s.record.txid) {
    recordTxid = s.record.txid;
  } else if ((state === 'waiting' || state === 'leaving') && s.waiting && typeof s.waiting.txid === 'string' && s.waiting.txid) {
    recordTxid = s.waiting.txid;
  }

  const confirmedRecord = !!(s.record && s.record.confirmed !== false);
  const canJoin = JOIN_ROWS.has(row);
  const canMove = SPEND_ROWS.has(row) && confirmedRecord;
  const canLeave = SPEND_ROWS.has(row) && confirmedRecord;
  const pendingNotice = pendingNoticeFor(s, row, state, poolSigner);

  return {
    stakerPubkey: typeof stakerPubkey === 'string' && stakerPubkey ? stakerPubkey : null,
    state,
    poolSigner,
    recordAtoms,
    recordTxid,
    stakedAtoms: decimalAtoms(stakedAtoms),
    liquidTseqAtoms: decimalAtoms(liquidTseqAtoms),
    canJoin,
    canMove,
    canLeave,
    pendingNotice,
  };
}

/// Build the wallet's human-readable approval display for delegateToPool.
export function buildDelegateApprovalDisplay({ origin, action, review, fmtAtoms, board = undefined, poolWarnings = delegationWarnings, pendingNotice = null, replacingPending = false }) {
  const isSwitch = action === 'move';
  const actionLabel = isSwitch ? 'Switch pool' : 'Join pool';
  const recordAtoms = decimalAtoms(isSwitch ? review.keeps : (review.recordAtoms ?? review.kept ?? '0'));
  const feeAtoms = decimalAtoms(review.fee ?? '0');
  const rows = [
    ['Site', origin],
    ['Action', actionLabel],
    ['Pool', poolDisplayLabel(review.signer, board)],
  ];
  if (isSwitch && review.from) rows.push(['Current pool', review.from]);
  rows.push(
    ['Target pool', review.signer],
    ['Delegation record', fmtAtoms(recordAtoms, 8) + ' tSEQ (' + recordAtoms + ' atoms)'],
    ['Max network fee', 'at most ' + fmtAtoms(feeAtoms, 8) + ' tSEQ (' + feeAtoms + ' atoms)'],
    ['Your stake', STAKE_WORDS.rowStakeValue],
  );
  if (replacingPending || review.again) {
    rows.push(['Pending step', pendingNotice || 'An earlier delegation step is still pending or unseen by the network; only one can go through.']);
  }

  const warnings = [];
  if (isSwitch) {
    warnings.push('Switching pools forfeits any unclaimed proportional pot rewards from your current pool (if it shares rewards via a split pot). Claim or have your share paid out before switching.');
  }
  if (board !== undefined && typeof poolWarnings === 'function') {
    const targetWarnings = poolWarnings({ signer: review.signer }, board) || [];
    for (const w of targetWarnings) {
      if (w && !warnings.includes(w)) warnings.push(w);
    }
  }
  if (replacingPending || review.again) {
    warnings.push('An earlier delegation step has not confirmed yet; confirming this action may replace or abandon it (only one can go through).');
  }

  const display = {
    text: isSwitch
      ? origin + ' asks you to switch your delegation to a different pool in one transaction. Your staked tSEQ does not move and neither pool can spend it.'
      : origin + ' asks you to delegate your stake to a pool. Your staked tSEQ does not move and the pool can never spend it.',
    rows,
  };
  if (warnings.length) {
    display.warning = warnings.join(' ');
  }
  if (!isSwitch) {
    display.detail = 'You can leave without asking anyone. The delegation record returns to your wallet when you leave, less the network fee.';
  }
  return display;
}

/// Build the wallet's human-readable approval display for undelegatePool.
export function buildUndelegateApprovalDisplay({ origin, review, fmtAtoms, pendingNotice = null, replacingPending = false }) {
  const backAtoms = decimalAtoms(review.back ?? '0');
  const feeAtoms = decimalAtoms(review.fee ?? '0');
  const rows = [
    ['Site', origin],
    ['Action', 'Leave pool'],
    ['Current pool', review.from || review.signer],
    ['Returned to wallet', 'at least ' + fmtAtoms(backAtoms, 8) + ' tSEQ (' + backAtoms + ' atoms)'],
    ['Max network fee', 'at most ' + fmtAtoms(feeAtoms, 8) + ' tSEQ (' + feeAtoms + ' atoms)'],
    ['Your stake', STAKE_WORDS.rowStakeStays],
  ];
  if (replacingPending) {
    rows.push(['Pending step', pendingNotice || 'An earlier delegation step is still unseen by the network; only one can go through.']);
  }
  if (Array.isArray(review.waiting) && review.waiting.length) {
    rows.push(['Pending join', STAKE_WORDS.leaveWaiting(poolName(review.waiting[0]))]);
  } else if (review.waitingUnchecked) {
    rows.push(['Pending join', STAKE_WORDS.leaveWaitingUnchecked]);
  }
  const warnings = [
    'Leaving a pool forfeits any unclaimed proportional pot rewards (if the pool shares rewards via a split pot). Claim or have your share paid out before leaving.',
  ];
  if (replacingPending) {
    warnings.push('An earlier move or leave has not been shown by the network yet; confirming this leave may replace or abandon it (only one can go through).');
  }
  return {
    text: origin + ' asks you to leave your current staking pool. Your tSEQ stays staked and can be delegated to another pool later.',
    rows,
    warning: warnings.join(' '),
  };
}

/// Full delegateToPool orchestration: validate -> inspect state -> prepare join
/// or atomic move review -> prompt explicit user approval -> confirm on approve
/// or drop review on cancel.
export async function delegateToPoolFlow({ origin, signer: rawSigner, deps }) {
  const signer = validatePoolSigner(rawSigner);
  const ownPub = deps.getStakerPublicKey();
  if (ownPub && signer === String(ownPub).toLowerCase()) {
    throw makeCodedError('SELF_DELEGATION', 'SELF_DELEGATION: cannot delegate to your own staking key');
  }
  const st = await deps.stakingStateNow();
  const row = inferRow(st || {});
  if (row === 1 || !st || st.state === 'unknown') {
    throw makeCodedError('STAKING_UNAVAILABLE', STAKE_WORDS.couldNotRead);
  }
  let action;
  let review;
  let shown;
  if (SPEND_ROWS.has(row) && st.record) {
    if (String(st.record.signer || '').toLowerCase() === signer) {
      throw makeCodedError('ALREADY_DELEGATED', 'ALREADY_DELEGATED: this wallet is already delegated to pool ' + signer);
    }
    action = 'move';
    review = await deps.prepareSpendReview(signer);
    shown = { kind: 'move', signer: review.signer, record: review.record, fee: review.fee };
  } else if (JOIN_ROWS.has(row)) {
    action = 'join';
    review = await deps.prepareJoinReview(signer);
    shown = { kind: 'join', signer: review.signer, kept: review.kept, fee: review.fee, coin: review.coin };
  } else {
    throw makeCodedError('PENDING_DELEGATION', STEP_WAITS);
  }
  try {
    let board;
    if (typeof deps.fetchPools === 'function') {
      try { board = await deps.fetchPools(); } catch { board = null; }
    }
    const rawState = st.state === 'rejoin' ? 'none' : st.state;
    const state = VALID_STATES.has(rawState) ? rawState : 'unknown';
    const pendingNotice = pendingNoticeFor(st, row, state, st.record && st.record.signer);
    const replacingPending = !!(review.again || row === 3 || REJOIN_ROWS.has(row));
    const display = buildDelegateApprovalDisplay({
      origin,
      action,
      review,
      fmtAtoms: deps.fmtAtoms,
      board,
      poolWarnings: deps.poolWarnings || delegationWarnings,
      pendingNotice,
      replacingPending,
    });
    return await deps.requestApproval(display, async () => {
      const res = await deps.confirmRecordReview(review.id, shown);
      return { txid: res.txid, action, poolSigner: signer };
    });
  } catch (e) {
    try { deps.dropRecordReview(review.id); } catch {}
    throw e;
  }
}

/// Full undelegatePool orchestration: inspect state -> prepare leave review ->
/// prompt explicit user approval -> confirm on approve or drop review on cancel.
export async function undelegatePoolFlow({ origin, deps }) {
  const st = await deps.stakingStateNow();
  const row = inferRow(st || {});
  if (row === 1 || !st || st.state === 'unknown') {
    throw makeCodedError('STAKING_UNAVAILABLE', STAKE_WORDS.couldNotRead);
  }
  if (JOIN_ROWS.has(row) || st.state === 'none' || st.state === 'rejoin') {
    throw makeCodedError('NOT_DELEGATED', 'this wallet is not currently delegated to a pool');
  }
  if (!SPEND_ROWS.has(row) || !st.record) {
    throw makeCodedError('PENDING_DELEGATION', STEP_WAITS);
  }
  const review = await deps.prepareSpendReview(null);
  const shown = { kind: 'leave', signer: review.signer, record: review.record, fee: review.fee };
  try {
    const pendingNotice = pendingNoticeFor(st, row, 'in-pool', st.record && st.record.signer);
    const replacingPending = row === 3;
    const display = buildUndelegateApprovalDisplay({
      origin,
      review,
      fmtAtoms: deps.fmtAtoms,
      pendingNotice,
      replacingPending,
    });
    return await deps.requestApproval(display, async () => {
      const res = await deps.confirmRecordReview(review.id, shown);
      return { txid: res.txid, action: 'leave' };
    });
  } catch (e) {
    try { deps.dropRecordReview(review.id); } catch {}
    throw e;
  }
}
