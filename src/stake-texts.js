// What the service worker answers about a staking review it will not send, and about a join it
// kept, in the words the popup shows. Plain module: the worker (src/staking.js) and the popup
// both import it, so the popup knows these answers by their text.
export const REVIEW_GONE = 'This review has expired or the wallet was locked since: open it again. Nothing was sent.';
export const REVIEW_MISMATCH = 'This review is not the one the wallet holds: open it again. Nothing was sent.';
export const WALLET_LOCKED = 'The wallet is locked: unlock it and open the review again. Nothing was sent.';
// What a staking read (the pool card, the stakes) answers with no wallet open.
export const WALLET_LOCKED_READ = 'The wallet is locked: unlock it to see its staking.';
// A join whose payment went and whose membership did not: kept, and finished by the wallet itself.
export const JOIN_KEPT = 'This join could not be finished just now. It is kept, and the wallet finishes it by itself; nothing more is paid.';
// Answers that end a review: it is not offered again, Back or Cancel closes it.
export const REVIEW_ENDED = [REVIEW_GONE, REVIEW_MISMATCH, WALLET_LOCKED, JOIN_KEPT];
