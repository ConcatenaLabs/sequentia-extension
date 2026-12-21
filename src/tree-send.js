// The review of a default-mode payment to a receive code in the tree: its fee, and the bound the
// send is held to where it is signed (the library's `max_fee`), by the web wallet's rules
// (its index.html treeSendReview). Pure but for the `quote` it is handed.
import { DEFAULT_WORDS, feeFromRefusal, sendableNow, sendableAfterFreeing } from '../vendor/default-arca.js';
import { fmtAtoms } from './util.js';

const count = (v) => {
  if (typeof v === 'bigint') return v >= 0n ? v : null;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v);
  return null;
};

// `quote(args)` is the library's `send_quote`. -> { fee, waits }: the fee in atoms of the asset as a
// string, or null when the review can show none (it then bounds nothing); `waits` when the payment
// goes through only after a round of the wallet's own. A quote that refuses the payment throws.
export async function treeQuote({ quote, request, atoms, asset, ticker, precision, held, arriving }) {
  try {
    const q = await quote({ request, amount: String(atoms), asset });
    const fee = count(q && q.fee);
    if (fee == null) throw new Error('send_quote returned an invalid fee');
    return { fee: String(fee), waits: false };
  } catch (e) {
    const said = String((e && e.message) || e);
    const upTo = (most) => new Error(`You can send up to ${fmtAtoms(most, precision)} ${ticker} this way now.`);
    // A channel's side would cover it: the library's own figures, or those its words give.
    if (e && e.kind === 'in_channel') {
      const most = count(e.most) ?? sendableAfterFreeing(atoms, said);
      if (most != null && most > 0n && most < BigInt(atoms)) throw upTo(most);
      const fee = count(e.fee) ?? feeFromRefusal(atoms, said);
      return { fee: fee == null ? null : String(fee), waits: true };
    }
    // Waits only for a round (or the planned coins are given up in one): the send does that itself.
    if (e && (e.kind === 'settle_first' || e.kind === 'planned')) return { fee: null, waits: true };
    if (/\bno command send_quote\b/.test(said)) return { fee: null, waits: false };
    if (!/in live coins|smallest leaf/.test(said)) throw e;
    const most = sendableNow(atoms, said);
    if (held > 0n && arriving <= 0n && (most == null || most <= 0n)) return { fee: null, waits: true };
    if (most != null && most > 0n) throw upTo(most);
    throw new Error(arriving > 0n ? DEFAULT_WORDS.stillArriving(ticker) : DEFAULT_WORDS.sendNoneNow(ticker));
  }
}

// The review's lines: the fee, what leaves the wallet, and when it arrives.
export function treeLines({ fee, waits, atoms, precision, ticker, minutes }) {
  const n = fee == null ? null : BigInt(fee);
  const lines = [];
  if (n == null) lines.push(`${DEFAULT_WORDS.feeLabel}: ${DEFAULT_WORDS.feeKeptSome}`);
  else if (n === 0n) lines.push(DEFAULT_WORDS.noFee);
  else {
    lines.push(DEFAULT_WORDS.fee(fmtAtoms(n, precision), ticker));
    lines.push(`${DEFAULT_WORDS.totalLabel}: ${fmtAtoms(BigInt(atoms) + n, precision)} ${ticker}`);
  }
  lines.push(waits ? DEFAULT_WORDS.goesThrough(minutes) : DEFAULT_WORDS.sendLine);
  return lines;
}

// The library's `send` arguments: a review that showed no figure sets no bound.
export function treeSendArgs({ request, atoms, asset, maxFee }) {
  if (maxFee == null) return { request, amount: String(atoms), asset };
  const bound = count(maxFee);
  if (bound == null) throw new Error(`invalid max_fee bound: ${String(maxFee)}`);
  return { request, amount: String(atoms), asset, max_fee: String(bound) };
}

// Runs a tree send bounded by `plan.maxFee`. If the library refuses because the fee rose,
// re-quotes via `reviewAgain` and returns `{ again }` (nothing was sent); any other error rethrows.
export async function sendOrReopen({ plan, send, reviewAgain, isFeeOver, note, onFeeOver }) {
  try {
    await send(treeSendArgs(plan));
    return { sent: true };
  } catch (e) {
    if (!isFeeOver(e)) throw e;
    if (onFeeOver) onFeeOver(e);
    return { sent: false, again: { ...await reviewAgain(), note } };
  }
}
