// The move down of the Bitcoin ark (default mode), as the web wallet's arkHoldTick does it
// (#166): it never runs while a person reviews or makes a BTC payment, nor within a minute after
// one; a refusal is tried again after 2, 4, 8 ... at most 60 minutes, not every two minutes; and it
// is sized for its own fee, so the ark rests at its level rather than that fee below it.
// The host, the wallet and the clock come in through `d`, so the whole of it can be driven.
import { moveWaits, moveRetryMs, moveOutSats } from '../vendor/ark-limits.js';

export const MOVE_DOWN_EVERY_MS = 120_000;
const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };

// d: { now, isDefault, arkOpen, over() -> sats above the resting level, reviewing() -> bool,
//      address(), host(op, args) -> the ark host's answer, afterMove(), tag() -> the wallet's tag }
export function createMoveDown(d) {
  const now = d.now || Date.now;
  // `generation` moves on at every reset, so a call begun before it can no longer touch the new
  // session's lock, backoff or quiet; `activeOps` counts BTC prepares and sends in flight.
  let generation = 0, busy = false, askedAt = 0, personAt = 0, fails = 0, nextAt = 0, tag = null, activeOps = 0;
  const quiet = () => activeOps > 0 || moveWaits({ reviewing: !!d.reviewing(), personAt, now: now() });
  const notePerson = () => { personAt = now(); };
  return {
    // A person began, went on with, or ended a BTC payment: the quiet runs from now.
    notePerson,
    // Runs a BTC prepare or send: the move down is held off for as long as it runs, however
    // long, and for a minute after it ends, even when it throws.
    async duringPayment(fn) {
      const gen = generation;
      activeOps++; notePerson();
      try { return await fn(); }
      finally { if (gen === generation) { activeOps = Math.max(0, activeOps - 1); notePerson(); } }
    },
    // The wallet closed or another was opened: nothing carries over (a refusal's backoff included),
    // and a move still being made is cancelled.
    reset() {
      generation++;
      fails = 0; nextAt = 0; askedAt = 0; busy = false; personAt = 0; tag = null; activeOps = 0;
    },
    state: () => ({ fails, nextAt, personAt }),
    async moveDownSoon() {
      // The lock is taken before the first await, so two calls at once make one move.
      if (busy || now() - askedAt < MOVE_DOWN_EVERY_MS) return null;
      const gen = generation;
      busy = true;
      try {
        if (!(await d.isDefault()) || gen !== generation) return null;
        if (!(await d.arkOpen()) || gen !== generation) return null;
        const t = d.tag ? await d.tag() : null;
        if (gen !== generation) return null;
        if (t !== tag) { if (tag !== null) { fails = 0; nextAt = 0; personAt = 0; } tag = t; }
        if (now() < nextAt || quiet()) return null;
        askedAt = now();
        const over = big(await d.over());
        if (gen !== generation || !(over > 0n)) return null;
        const to = await d.address();
        if (gen !== generation) return null;
        const q = await d.host('quote', { to, sats: String(over) });
        if (gen !== generation) return null;
        if (!q || q.short) throw new Error('the ark cannot quote the move');
        let fee = null;
        if (typeof q.fee === 'bigint') fee = q.fee;
        else if (typeof q.fee === 'number' && Number.isSafeInteger(q.fee)) fee = BigInt(q.fee);
        else if (typeof q.fee === 'string' && /^\d+$/.test(q.fee)) fee = BigInt(q.fee);
        if (fee === null || fee < 0n) throw new Error('the ark quoted no valid fee for the move');
        const max = big(await d.host('max', { to }));
        if (gen !== generation) return null;
        const sats = moveOutSats(over, fee, max);
        if (!(sats > 0n)) return null;
        // A person who began a payment meanwhile goes first.
        if (quiet()) return null;
        const r = await d.host('send', { to, sats: String(sats) });
        if (gen !== generation) return { sats: String(sats), txid: (r && r.txid) || null };
        fails = 0; nextAt = 0;
        console.info('[ark limit] moved', String(sats), 'sat of BTC to the wallet\'s address', r && r.txid);
        await d.afterMove();
        return { sats: String(sats), txid: (r && r.txid) || null };
      } catch (e) {
        if (gen !== generation) return null;
        fails++; nextAt = now() + moveRetryMs(fails);
        console.warn('[ark limit] moving out:', (e && e.message) || e, '- tried again in', Math.round(moveRetryMs(fails) / 60000), 'min');
        return null;
      } finally { if (gen === generation) busy = false; }
    },
  };
}
