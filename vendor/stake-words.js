// What the Stake tab says about taking a stake back, about a pool and about its reviews, in one
// place so every string is checked against the words a default screen may not show
// (stake-words.test.mjs). The steps have Ambra for Android's names (app/lib/src/data/stake_words.dart),
// so the two wallets say the same thing: **Take back** (the stake stops counting and starts its
// wait) and **Return to wallet** (once the wait is over, it is spendable again). One word for one
// step, on the stake's line, its button, its review and the idle-stake question alike.

// A pool by name, as Ambra names it: never its full key on a default screen.
export const poolName = (signer) => 'Pool ' + String(signer || '').slice(0, 8);

// A date as every staking screen writes it: "1 Jan 2027", never in a locale's numbers.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function formatDate(when) {
  const d = when instanceof Date ? when : new Date(when);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

// What a pool pays, in Ambra's words, from the board's description of its payout policy
// (app/lib/src/data/stake_words.dart poolPayout).
function pct(v) { return v === Math.round(v) ? `${v}%` : `${v.toFixed(2).replace(/0$/, '')}%`; }
// Given a pool from the board, its policy in force decides (`mode`, `commission_bp`); a pool with
// none has promised nothing. Given the board's sentence alone, it is read as Ambra reads it.
export function poolPayout(board) {
  if (board && typeof board === 'object') {
    const f = board.policy_in_force;
    if (!f || typeof f !== 'object' || typeof f.mode !== 'string') return 'Has promised to pay nothing: it keeps what its blocks earn.';
    const bp = Number(f.commission_bp);
    const commission = Number.isFinite(bp) ? `a ${pct(bp / 100)} commission` : 'its commission';
    if (f.mode === 'split') return `Pays each member its share of every block, less ${commission}.`;
    if (f.mode === 'lottery') return `Pays one member per block, drawn by stake: your share over time, in occasional lumps, less ${commission}.`;
    if (f.mode === 'direct') return 'Pays a fixed address it chose; nothing obliges it to share with you.';
    return poolPayout(board.payout);
  }
  const line = String(board || '');
  const m = line.match(/commission ([0-9.]+)%/);
  const n = m ? Number(m[1]) : NaN;
  const commission = Number.isFinite(n) ? `a ${pct(n)} commission` : 'its commission';
  if (line.includes('no policy committed')) return 'Has promised to pay nothing: it keeps what its blocks earn.';
  if (line.includes('(split)') || line.startsWith('pays every delegator')) return `Pays each member its share of every block, less ${commission}.`;
  if (line.includes('lottery')) return `Pays one member per block, drawn by stake: your share over time, in occasional lumps, less ${commission}.`;
  if (line.startsWith('pays a committed address')) return 'Pays a fixed address it chose; nothing obliges it to share with you.';
  return 'Has promised to pay nothing: it keeps what its blocks earn.';
}

export const STAKE_WORDS = Object.freeze({
  // The two steps.
  takeBack: 'Take back',
  returnToWallet: 'Return to wallet',

  // A stake's line, by state.
  lockedUntilBlock: (block, blocks, days) => `can be taken back from block ${block} (${blocks} blocks, about ${days} days)`,
  lockedUntilDate: (date, days) => `can be taken back from ${date} (about ${days} days)`,
  unlocked: 'its lock has passed: Take back stops it counting as stake, and about two weeks later it can return to this wallet',
  takingBackSent: 'Taking back · waiting for the network to confirm it',
  takingBack: (block, blocks, days) => `Taking back · ready to return to this wallet after Bitcoin block ${block}`
    + (blocks != null ? ` (${blocks} blocks to go, about ${days} days)` : ''),
  ready: 'Taken back · ready to return to this wallet',
  returning: 'Returning to this wallet · waiting for the network to confirm it',
  spentElsewhere: 'spent by another transaction; no longer staked',
  badge: { unbonding: 'taking back', claimable: 'ready', claiming: 'returning', left: 'spent', pending: 'pending' },

  // The Stake card's own sentences.
  thenRow: 'Then taking it back',
  thenValue: 'about two weeks (2,016 Bitcoin blocks)',
  note: 'Staked from this wallet. Once a stake’s lock has passed, Take back stops it counting as stake at once, '
    + 'and about two weeks later (2,016 Bitcoin blocks) Return to wallet puts it back in your balance.',
  stakeWhat: 'Locks this tSEQ in a stake that only this wallet can spend. Once its lock has passed you can take it back, '
    + 'and about two weeks later return it to this wallet.',

  // Take back: its review.
  takeBackTitle: (amount) => `Take back ${amount}?`,
  takeBackThen: 'It stops counting as stake once this confirms, and is ready to return to this wallet about two weeks '
    + '(2,016 Bitcoin blocks) later. The network fee is taken from it.',
  takeBackSent: 'Taking back:',

  // Return to wallet: its review.
  returnTitle: (amount) => `Return ${amount} to your wallet?`,
  returnThen: 'This puts it back in your balance, where it can be spent. The network fee is taken from it.',
  returnSent: 'Returning to your wallet:',
  returnNotYet: 'Not ready yet: it can return to this wallet in a few minutes. Try again then.',

  // Moving to another pool, and leaving one: their reviews.
  moveTitle: (pool) => `Move to ${pool}?`,
  moveBody: 'Your stake makes blocks through the new pool instead. Your stake does not move, and neither pool can spend it.',
  leaveTitle: 'Leave this pool?',
  leaveBody: 'Your stake stops making blocks through this pool. This does not take your stake back: your tSEQ stays '
    + 'staked, and you can join another pool.',
  leaveBack: (amount) => `${amount} kept with the pool comes back to this wallet`,
  moving: 'Moving to the new pool:',
  leaving: 'Leaving the pool:',

  // A join's review.
  joinTitle: (pool) => `Join ${pool}?`,
  joinBody: 'Your stake makes blocks through this pool. Your stake does not move, and the pool can never spend it. '
    + 'You can leave without asking anyone. What you trust the pool with is paying you what it promised.',
  joinKeeps: (amount) => `${amount} is kept with the pool while you are in it, and comes back when you leave, less the network fee of leaving`,
  joinUses: (amount) => `${amount} set aside by an earlier join is used, so nothing more is paid`,

  // Rows of these reviews.
  rowPool: 'Pool',
  rowFee: 'Network fee',
  rowFees: 'Network fees',
  rowStake: 'Your stake',
  rowStakeValue: 'does not move; the pool can never spend it',
  rowKept: 'Kept with the pool',
  rowBack: 'Comes back to this wallet',
  rowAmount: 'Amount',
  // A fee shown at the size every wallet prices that step at, the most it can be: Confirm pays the
  // fee for the size actually built, never more.
  atMost: (amount) => `at most ${amount}`,
  atLeast: (amount) => `at least ${amount}`,
  // A join that takes the place of an earlier one still waiting, and of what was built on it.
  rowReplaces: 'Replaces',
  replaces: (pool, date, after) => {
    const steps = (Array.isArray(after) ? after : []).map((k) => (k === 'move' ? 'a move to another pool' : k === 'leave' ? 'leaving that pool' : 'a payment'));
    const more = steps.length ? `, and ${steps.length === 1 ? steps[0] : steps.slice(0, -1).join(', ') + ' and ' + steps.at(-1)} made after it on another page or device` : '';
    return `Your join to ${pool}, waiting since ${date}${more}. The network has not taken ${steps.length ? 'them' : 'it'}; this join takes ${steps.length ? 'their' : 'its'} place.`;
  },
  // Before this session has read the network's fees, nothing is built.
  ratesReading: 'Reading today\u2019s network fees. Joining, moving, leaving and taking back wait until they are read.',
  ratesFailed: 'Today\u2019s network fees could not be read, so joining, moving, leaving and taking back wait. Nothing was done.',
  tryAgain: 'Try again',

  // A pool that shares its earnings in a pot anyone can pay out.
  potWarning: 'This pool shares what it earns in a pot on the chain that anyone can pay out. If you leave before '
    + 'your share is paid out, you give it up: have it paid out first.',

  // Leaving when what the membership holds cannot pay even the network's minimum fee (Ambra's words).
  leaveUnaffordable: 'At today\u2019s network fees, leaving this pool costs more than the membership holds. Your stake is not '
    + 'affected and can still be taken back; the membership can be left once fees are lower.',
  // A join of this wallet still waiting for the network when it leaves a pool.
  leaveWaiting: (pool) => `A join of this wallet is still waiting for the network: once you leave, it puts this wallet in ${pool}.`,
  rowWaiting: 'Then',
  rowStakeStays: 'stays staked',
  joiningToast: 'Joining the pool:',
  // The pool card.
  inPool: 'In a pool: your stake makes blocks through the pool below. Your stake has not moved.',
  joining: 'Joining: waiting for the network to confirm it. Until it does, your stake counts for you alone.',
  poolCard: 'A pool makes blocks with your stake, so a stake too small to make blocks often, or a wallet you would rather '
    + 'keep closed, still earns. Your stake never moves and the pool can never spend it: it may only make blocks with your '
    + 'stake. Leaving the pool returns what the membership holds, less a network fee, and needs no one\u2019s permission.',
  // The pool list, in the forms the reviews and the question use.
  share: (pct) => `${pct} of all stake`,
  members: (n) => (Number(n) === 1 ? '1 member' : `${n} members`),
  poolLine: (amount, share, members, verdict) => `${amount} · ${share} · ${members} · ${verdict}`,

  // A pool that would hold a third or more of all stake with this wallet's stake in it (idle-stake.js
  // shareWith): on its line in the list, and as a row of a join's or a move's review. It says the
  // share and nothing about what a pool of that size can do.
  poolLarge: (pct) => `With your stake in it, this pool would hold ${pct} of all stake: a third or more.`,
  poolLargeNow: (pct) => `With your stake in it, this pool holds ${pct} of all stake: a third or more.`,
  rowPoolSize: 'Its size',

  // The pool card's warnings.
  notOnBoard: 'This pool is not on the pool list right now, so what it has committed to pay cannot be shown.',
  policyChange: (payout, date, blocks) => `This pool has announced a change to what it pays, from about ${date} (in ${blocks} blocks): `
    + `${payout} If you do not accept it, leave the pool before then.`,
  lowReliability: 'This pool has made far fewer blocks than its stake is owed. While that lasts, your stake earns you little through it.',

  // What a join that met another page's or device's join says.
  otherDevice: 'This wallet joined a pool from another page or device a moment ago. What this page set aside for it '
    + 'stays yours, and the next join uses it.',
});

// Every string, for the word check.
export function allStakeWords() {
  const W = STAKE_WORDS, out = [];
  for (const v of Object.values(W)) {
    if (typeof v === 'string') out.push(v);
    else if (typeof v === 'function') out.push(v('1 tSEQ', '10', '2'));
    else if (v && typeof v === 'object') out.push(...Object.values(v));
  }
  out.push(poolName('03be464a71ba13c5'), formatDate(Date.UTC(2027, 0, 1, 12)));
  for (const line of ['pays every delegator its exact proportional share (split): ... operator commission 10.00%',
    'pays one delegator per block ... (lottery), operator commission 5.00%', 'pays a committed address on every block (direct)',
    'no policy committed: this pool keeps everything the blocks it produces earn']) out.push(poolPayout(line));
  return out;
}
