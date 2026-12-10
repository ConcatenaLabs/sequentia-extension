// The wallet's own sends the network no longer has.
//
// After a send, the wallet holds it at once and keeps it in its list of own sends
// (vendor/own-txs.js), applied again after every scan that has not returned it yet, for up to an
// hour. A send can leave every mempool without confirming: evicted when the mempool is full,
// expired, or replaced by another transaction spending the same coins (another device with the
// same phrase, a maker's replacement of a fill). Kept in the list, its coins would read as spent
// and its change as spendable when neither is true.
//
// Two ways it leaves the list:
//  - the explorer no longer has it: `/tx/<txid>` answers 404 at two reads at least a minute
//    apart (one miss can be an explorer that has not caught up). `/tx/<txid>/status` cannot say
//    this: it answers 200 `{"confirmed":false}` for any id, known or not.
//  - a scan shows one of its inputs spent by a different transaction: the list's own
//    `dropBeaten(wollet, ring, toTx)`, once the vendored file offers it.

export const MISS_GAP_MS = 60_000;

// Misses per transaction: `note` takes the explorer's answer to `/tx/<txid>` (an HTTP status, or
// null for no answer, which is not a miss); `left` is true after two misses a minute apart; a
// transaction is read at most once a minute (`due`).
export function createMissBook({ gapMs = MISS_GAP_MS } = {}) {
  const m = new Map();   // txid -> { misses, first, last, checked }
  const left = (txid) => { const e = m.get(txid); return !!e && e.misses >= 2 && e.last - e.first >= gapMs; };
  return {
    due(txid, now = Date.now()) { const e = m.get(txid); return !e || now - (e.checked || 0) >= gapMs; },
    // -> true when this answer is the one that makes it gone.
    note(txid, status, now = Date.now()) {
      const e = m.get(txid) || { misses: 0, first: 0, last: 0, checked: 0 };
      e.checked = now; m.set(txid, e);
      if (status === 404) {
        const was = left(txid);
        if (!e.misses) e.first = now;
        e.misses++; e.last = now;
        return !was && left(txid);
      }
      if (status != null && status >= 200 && status < 300) m.delete(txid);
      return false;
    },
    left,
    forget(txid) { m.delete(txid); },
  };
}

// The list's entries a scan shows beaten (an input spent by a different transaction the wallet
// holds), removed from `ring` in place: [{ txid, by }]. Empty while the vendored list does not offer
// `dropBeaten`: the misses above then find such a send, a minute or two later.
export function dropBeatenFrom(ownTxs, w, ring, toTx) {
  if (!ownTxs || typeof ownTxs.dropBeaten !== 'function') return [];
  try { return (ownTxs.dropBeaten(w, ring, toTx) || []).filter((d) => d && typeof d.txid === 'string'); } catch { return []; }
}

// The record of a dropped send, kept so that History says what happened to it. At most `keep`,
// newest first, none older than `maxAgeMs`.
export const DROPPED_KEEP = 20;
export const DROPPED_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export function keepDropped(list, rec, now = Date.now(), keep = DROPPED_KEEP, maxAgeMs = DROPPED_MAX_AGE_MS) {
  const out = [rec, ...(list || []).filter((r) => r && r.txid !== rec.txid)];
  return out.filter((r) => now - Number(r.at || 0) <= maxAgeMs).slice(0, keep);
}

// What History says under a dropped send.
export const DROPPED_WORDS = {
  gone: 'Dropped by the network: it will not confirm, and its coins are spendable again',
  replaced: 'Replaced by another transaction spending the same coins: it will not confirm',
};
