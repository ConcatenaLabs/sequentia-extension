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
//  - a scan shows one of its inputs spent by a different transaction the wallet holds (in a block,
//    or not one of the list's own): `dropBeaten(wollet, ring, toTx)`, the vendored list's once it
//    offers one, the host's until then.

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

// The inputs of an Elements transaction, from its hex: ["txid:vout"], coinbase inputs left out.
export function inputsOf(hex) {
  const h = String(hex || '');
  const b = new Uint8Array(h.length / 2);
  for (let i = 0; i < b.length; i++) b[i] = parseInt(h.substr(i * 2, 2), 16);
  let o = 4 + 1;                                   // version, then the witness flag Elements always writes
  const vi = () => { const x = b[o++]; if (x < 0xfd) return x; if (x === 0xfd) { const v = b[o] | (b[o + 1] << 8); o += 2; return v; } const v = (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 2 ** 24; o += 4; return v; };
  const u32 = () => { const v = (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 2 ** 24; o += 4; return v; };
  const conf = () => { const p = b[o]; o += p === 0 ? 1 : p === 1 ? 9 : 33; };
  const out = [];
  for (let n = vi(); n > 0; n--) {
    const id = Array.from(b.subarray(o, o + 32)).reverse().map((x) => x.toString(16).padStart(2, '0')).join('');
    o += 32;
    const index = u32();
    const scriptLen = vi(); o += scriptLen;        // scriptSig (vi moves o past its own length first)
    o += 4;                                        // sequence
    if (index !== 0xffffffff && index >= 0x80000000) { o += 64; conf(); conf(); }   // an issuance
    if (!/^0{64}$/.test(id) || index !== 0xffffffff) out.push(`${id}:${index === 0xffffffff ? index : index & 0x3fffffff}`);
  }
  return out;
}

// The list's entries a scan shows beaten, removed from `ring` in place: [{ txid, by }]. An entry is
// beaten when one of its inputs is spent by another transaction the wallet holds that is in a block,
// or that is not one of the list's own (the scan returned it: another device's, a maker's). Two
// sends of the list's own that conflict, neither in a block, are left to the misses above.
// This is the interface the vendored list offers as `dropBeaten(wollet, ring, toTx)`: the
// vendored one is used once it does.
export function hostDropBeaten(w, ring, toTx) {
  const ids = ring.map((e) => { try { return toTx(e.hex).txid().toString(); } catch { return null; } });
  const own = new Set(ids.filter(Boolean));
  const spentBy = new Map();
  let txs = [];
  try { txs = w.transactions(); } catch { return []; }
  for (const t of txs) {
    let id, hex;
    try { id = t.txid().toString(); hex = t.tx().toString(); } catch { continue; }
    const counts = t.height() != null || !own.has(id);
    if (!counts) continue;
    try { for (const i of inputsOf(hex)) spentBy.set(i, id); } catch {}
  }
  const out = [];
  for (let k = ring.length - 1; k >= 0; k--) {
    const id = ids[k];
    if (!id) continue;
    let by = null;
    try { by = inputsOf(ring[k].hex).map((i) => spentBy.get(i)).find((x) => x && x !== id) || null; } catch {}
    if (by) { ring.splice(k, 1); if (!out.some((d) => d.txid === id)) out.push({ txid: id, by }); }
  }
  return out;
}

// The vendored list's `dropBeaten` when it offers one, else the host's: [{ txid, by }].
export function dropBeatenFrom(ownTxs, w, ring, toTx) {
  const f = ownTxs && typeof ownTxs.dropBeaten === 'function' ? ownTxs.dropBeaten : hostDropBeaten;
  try { return (f(w, ring, toTx) || []).filter((d) => d && typeof d.txid === 'string'); } catch { return []; }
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
