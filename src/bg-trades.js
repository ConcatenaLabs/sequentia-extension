// The service worker's side of following the popup's trades in the background
// (sequentia-extension#94; the follower itself is src/trade-follow.js, run in the offscreen document,
// whose localStorage holds the records the popup keeps).
//
// When: once at once after an unlock and after the service worker starts while the wallet is
// unlocked (a restart mid-trade picks its trades up where their records left them); when the popup
// closes (its follow lock let go of); when the popup confirms a trade; on the alarm, every half
// minute; and, while a trade is open, again at the composer's pace (every few seconds while a person
// would watch it move, every half minute after). A pass the popup holds the lock for moves nothing.
//
// For whom: the wallet open now, unlocked, with an operator joined. Each pass is given that wallet as
// { tag, token }: the token is new for every unlocked session of a wallet and operator, and `stop`
// (a lock, the auto-lock, a wallet made or removed, an operator joined) ends it at once. After a stop,
// and in a service worker just started, nothing is followed until the wallet is open again: a kick
// for 'boot' (the service worker started, the wallet unlocked and open), 'unlock' (an unlock or a
// wallet made, once it is open) or 'operator' (a join ended) resumes; the alarm, the scheduler, the
// popup closing or a trade confirmed never do. A wallet made changes the unlocked phrase before the
// open wallet's tag: in between, the tag still names the wallet before. Every command
// a pass asks is answered (`answer`) only while its token is the current one and the wallet open is
// still its own; and once more, synchronously, just before it goes to the leaf wallet or the Bitcoin
// ark (`guard`), whose hosts also refuse a command for another wallet than the one they hold open.
// Anything else is refused with src/wallet-stopped.js, before it is sent: nothing is signed, handed
// over or paid for a wallet after it was locked, left or changed.

import { walletStopped } from './wallet-stopped.js';

export const TRADES_ALARM = 'userTrades';
export const TRADES_ALARM_MINUTES = 0.5;
// The composer's own pace (src/trade-follow.js FOLLOW_FAST_MS, vendor/user-composer.js FOLLOW_SLOW_MS),
// kept here so the service worker loads none of the composer.
export const PASS_FAST_MS = 4000;
export const PASS_SLOW_MS = 30_000;
// The kicks that say the wallet is open (again) and may be followed.
export const RESUMING = Object.freeze(['boot', 'unlock', 'operator']);

// io: {
//   unlocked() -> whether the wallet is unlocked now; walletTag() -> the open wallet's tag;
//   operator() -> the operator it joined ({ server }) or null;
//   pass(wallet) -> the offscreen follower's answer ({ ran, why, open, fast });
//   tellStop() -> tells the offscreen follower to let its engine go (never brings it up);
//   leaf(command, args, { tag, guard }), ark(method, args, { tag, guard }): one command, sent only
//     while `guard()`; restricted(method, params, { tag, guard }), context(assets), btcAtAddress(), btcMove(sats), prepare(), changed(tag, what);
//   popupOpen() -> whether a popup is open; token() -> a fresh unguessable token;
//   setTimeout, clearTimeout, log }
export function makeConductor(io) {
  const setT = io.setTimeout || ((f, ms) => setTimeout(f, ms));
  const clearT = io.clearTimeout || ((t) => clearTimeout(t));
  const log = io.log || (() => {});
  let epoch = 0;          // raised by every stop
  let current = null;     // { tag, server, token, epoch }: the wallet followed now
  let paused = true;      // until a wallet is open in this service worker (RESUMING), and after every stop
  let timer = null, running = null, again = null;

  // The wallet to follow now, or null: unlocked, joined, its token kept while nothing changed.
  async function walletNow() {
    if (paused) return null;
    const e = epoch;
    const [unlocked, tag, op] = await Promise.all([io.unlocked(), io.walletTag(), io.operator()]);
    if (e !== epoch || paused) return null;
    if (!unlocked || !tag || !op || !op.server) return null;
    if (current && current.epoch === epoch && current.tag === tag && current.server === op.server) return current;
    // Another wallet or operator than the one followed, with no stop through here: what was
    // started for the one before is not this one's.
    if (current) epoch++;
    current = { tag, server: op.server, token: String(io.token()), epoch };
    return current;
  }

  // Synchronous: whether `w` ({ tag, token }) is the wallet followed now.
  const live = (w) => !!w && !!current && current.epoch === epoch && current.token === w.token && current.tag === w.tag;

  // A command of a pass for wallet `w`: answered only for the wallet open, unlocked and joined now.
  async function gate(w) {
    if (!live(w)) throw walletStopped();
    const now = await walletNow();
    if (!now || now.token !== w.token || !live(w)) throw walletStopped();
    return now;
  }

  // A pass's ask, from the offscreen document: { op, wallet, ... }.
  async function answer(msg) {
    const m = msg || {};
    const w = await gate(m.wallet);
    const guard = () => live(w);
    switch (m.op) {
      // Whether the wallet is still the one followed, before something of it is handed to a maker.
      case 'check': return true;
      case 'leaf': return await io.leaf(String(m.command), m.args || {}, { tag: w.tag, guard });
      case 'ark': return await io.ark(String(m.method), m.args, { tag: w.tag, guard });
      case 'restricted': return await io.restricted(String(m.method), m.params || {}, { tag: w.tag, guard });
      case 'onchain': return await io.onchain(String(m.method), m.params || {}, { tag: w.tag, guard });
      case 'context': return await io.context(Array.isArray(m.assets) ? m.assets.map(String) : []);
      case 'btcAtAddress': return String(await io.btcAtAddress());
      case 'btcMove': if (!guard()) throw walletStopped(); await io.btcMove(String(m.sats), { tag: w.tag, generation: w.token, guard }); return true;
      case 'prepare': if (!guard()) throw walletStopped(); io.prepare(); return true;
      case 'changed': io.changed(w.tag, { id: m.id || null, state: m.state || null }); return true;
      default: throw new Error('no such ask: ' + String(m.op));
    }
  }

  // One pass now (or right after the one under way), and the next one scheduled while a trade is open.
  function kick(why = 'kick') {
    if (RESUMING.includes(why)) paused = false;
    if (running) { again = again || why; return running; }
    if (timer) { clearT(timer); timer = null; }
    running = (async () => {
      const w = await walletNow().catch(() => null);
      if (!w) { io.alarm?.(false); return { ran: false, why: 'no-wallet', open: 0 }; }
      let r;
      try { r = await io.pass({ tag: w.tag, token: w.token }); } catch (e) {
        log('[trades] the pass did not run:', e && e.message);
        return { ran: false, why: 'error', open: 0 };
      }
      // Stopped meanwhile: nothing more for that wallet.
      if (!live(w) || r?.why === 'stopped') return r;
      const open = Number(r && r.open) || 0;
      io.alarm?.(open > 0);
      if (open > 0) {
        // The popup follows: looked at again at the slow pace, or soon once no popup is open (its
        // lock may still be let go of as it closes).
        const ms = r.why === 'held' ? (io.popupOpen && io.popupOpen() ? PASS_SLOW_MS : PASS_FAST_MS)
          : r.why === 'yielded' ? PASS_SLOW_MS
          : r.fast ? PASS_FAST_MS : PASS_SLOW_MS;
        timer = setT(() => { timer = null; kick('timer'); }, ms);
      }
      return r;
    })().finally(() => {
      running = null;
      if (again) { const w = again; again = null; kick(w); }
    });
    return running;
  }

  // A lock, the auto-lock, another wallet, the wallet removed, an operator joined: nothing more is
  // answered or scheduled for the wallet followed until now, from this moment (synchronously).
  function stop(why = 'stop') {
    epoch++;
    io.invalidate?.();
    io.alarm?.(false);
    paused = true;
    current = null; again = null;
    if (timer) { clearT(timer); timer = null; }
    log('[trades] stopped:', why);
    return Promise.resolve().then(() => io.tellStop()).catch(() => {});
  }

  return { kick, stop, answer, walletNow, live, state: () => ({ epoch, paused, current: current ? { ...current } : null, scheduled: !!timer, running: !!running }) };
}

// A refusal as it goes back over the message: its words, and what the engine reads of it.
export function errorWire(e) {
  const out = { message: String((e && e.message) ?? e) };
  for (const k of ['kind', 'code', 'status', 'asset']) if (e && e[k] !== undefined && e[k] !== null) out[k] = e[k];
  if (e && Array.isArray(e.release)) out.release = e.release;
  return out;
}
// The service worker's answer to a pass's command (`utrade-ask`): { ok, value } or { ok: false, error }.
export async function answerWire(conductor, msg) {
  try { return { ok: true, value: await conductor.answer(msg) }; } catch (e) { return { ok: false, error: errorWire(e) }; }
}
