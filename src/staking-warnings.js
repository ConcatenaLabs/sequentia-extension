// What a delegator must be told about the pool they are in.
//
// Kept free of the wasm engine on purpose, so it can be tested directly: this
// is the safety-critical copy of the whole staking feature. Delegation is
// non-custodial by construction, so the chain already guarantees that a pool
// cannot take a delegator's coins. What it does NOT guarantee is that a pool
// pays anything at all, and the one protection there is a notice period before
// a payout policy can change. A notice period is worth exactly what the
// delegator notices, so these strings are the protection, not decoration.
// The words are the web wallet's (its pool card, and vendor/stake-words.js).
import { STAKE_WORDS, poolPayout, formatDate } from '../vendor/stake-words.js';

/// Warnings for `record` (this wallet's delegation, or null) against `board`
/// (the pool board's feed, or null when it could not be read). Whether the
/// membership has confirmed is the pool card's status line, not a warning.
export function delegationWarnings(record, board) {
  if (!record) return [];
  const out = [];
  const pool = board && (board.pools || []).find((p) => p.signer === record.signer);
  if (!pool) {
    out.push(STAKE_WORDS.notOnBoard);
    return out;
  }
  if (pool.declared === false) {
    // Delegating to a plain staker is allowed and the chain will not stop it,
    // but the wallet should not let anyone believe they joined a pool.
    out.push('This signer has not declared itself a pool: it has committed to no payout policy and never asked for '
      + 'delegations. It keeps everything its blocks earn, and nothing on the chain obliges it to pay you.');
  } else if (!pool.policy_in_force) {
    out.push('This pool has committed to no payout policy, so by default it keeps everything its blocks earn. Nothing on the chain obliges it to pay you.');
  } else if (pool.policy_in_force.mode === 'direct') {
    out.push('This pool pays a committed address. The chain stops it redirecting the reward silently, but does not check that address shares anything with you.');
  } else if (pool.policy_in_force.mode === 'split') {
    out.push(STAKE_WORDS.potWarning);
  }
  for (const q of (pool.policy_pending || [])) {
    const when = new Date(Date.now() + q.blocks_away * (board.block_seconds || 60) * 1000);
    out.push(STAKE_WORDS.policyChange(poolPayout({ policy_in_force: q }), formatDate(when), Number(q.blocks_away).toLocaleString('en-US')));
  }
  if (pool.reliability !== undefined && pool.reliability < 0.5) {
    out.push(STAKE_WORDS.lowReliability);
  }
  return out;
}
