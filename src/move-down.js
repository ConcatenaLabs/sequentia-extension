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
  let busy = false, askedAt = 0, personAt = 0, fails = 0, nextAt = 0, tag = null;
  const reset = () => { fails = 0; nextAt = 0; askedAt = 0; busy = false; };
  const quiet = () => moveWaits({ reviewing: !!d.reviewing(), personAt, now: now() });
  return {
    // A person began, went on with, or ended a BTC payment: the quiet runs from now.
    notePerson() { personAt = now(); },
    // The wallet closed or another was opened: nothing carries over (a refusal's backoff included).
    reset() { reset(); personAt = 0; tag = null; },
    state: () => ({ fails, nextAt, personAt }),
    async moveDownSoon() {
      if (busy || now() - askedAt < MOVE_DOWN_EVERY_MS || !(await d.isDefault()) || !(await d.arkOpen())) return null;
      const t = d.tag ? await d.tag() : null;
      if (t !== tag) { if (tag !== null) { fails = 0; nextAt = 0; personAt = 0; } tag = t; }
      if (now() < nextAt || quiet()) return null;
      busy = true; askedAt = now();
      try {
        const over = big(await d.over());
        if (!(over > 0n)) return null;
        const to = await d.address();
        const q = await d.host('quote', { to, sats: String(over) });
        if (!q || q.short) throw new Error('the ark cannot quote the move');
        const max = big(await d.host('max', { to }));
        const sats = moveOutSats(over, q.fee != null ? q.fee : 0n, max);
        if (!(sats > 0n)) return null;
        // A person who began a payment meanwhile goes first.
        if (quiet()) return null;
        const r = await d.host('send', { to, sats: String(sats) });
        fails = 0; nextAt = 0;
        console.info('[ark limit] moved', String(sats), 'sat of BTC to the wallet\'s address', r && r.txid);
        await d.afterMove();
        return { sats: String(sats), txid: (r && r.txid) || null };
      } catch (e) {
        fails++; nextAt = now() + moveRetryMs(fails);
        console.warn('[ark limit] moving out:', (e && e.message) || e, '- tried again in', Math.round(moveRetryMs(fails) / 60000), 'min');
        return null;
      } finally { busy = false; }
    },
  };
}
