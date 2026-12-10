// What the service worker answers about a staking review it will not send, in the words the popup
// shows. Plain module: the worker (src/staking.js) and the popup
// both import it, so the popup knows these answers by their text.
export const REVIEW_GONE = 'This review has expired or the wallet was locked since: open it again. Nothing was sent.';
export const REVIEW_MISMATCH = 'This review is not the one the wallet holds: open it again. Nothing was sent.';
export const WALLET_LOCKED = 'The wallet is locked: unlock it and open the review again. Nothing was sent.';
// What a staking read (the pool card, the stakes) answers with no wallet open.
export const WALLET_LOCKED_READ = 'The wallet is locked: unlock it to see its staking.';
// Answers that end a review: it is not offered again, Back or Cancel closes it.
export const REVIEW_ENDED = [REVIEW_GONE, REVIEW_MISMATCH, WALLET_LOCKED];

// What the explorer answered a send, as the shared staking module reads an answer (its
// answerClass): the kit's client reports it as "<url>/tx returned HTTP <status>: <words>", and the
// module reads the words alone, as the explorer gave them (this network's explorer passes on the
// last line of the node's own error, with no code). Anything else, a send no answer came back for,
// is kept as it was: the module then reads it as no answer.
export function explorerWords(message) {
  const m = /returned HTTP \d+: ([\s\S]*)$/.exec(String(message ?? ''));
  return m ? m[1].trim() : String(message ?? '');
}
