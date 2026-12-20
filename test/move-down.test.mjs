// #166: the move down of the Bitcoin ark waits for a person's BTC payment, backs off after a
// refusal, and is sized for its own fee (the web wallet's arkHoldTick).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMoveDown, MOVE_DOWN_EVERY_MS } from '../src/move-down.js';
import { moveRetryMs, moveOutSats } from '../vendor/ark-limits.js';

const MIN = 60_000;
function rig({ over = 100_000n, fee = 300n, max = 10n ** 9n, quoteShort = false } = {}) {
  const r = { t: 1_000_000, over, fee, max, reviewing: false, tag: 'w1', sends: [], quotes: [], failSend: 0, quoteShort, moved: 0, open: true };
  r.mover = createMoveDown({
    now: () => r.t,
    isDefault: async () => true,
    arkOpen: async () => r.open,
    tag: async () => r.tag,
    over: async () => r.over,
    reviewing: () => r.reviewing,
    address: async () => 'bc1qown',
    afterMove: async () => { r.moved++; },
    host: async (op, a) => {
      if (op === 'quote') { r.quotes.push(a); return r.quoteShort ? { short: true } : { sats: BigInt(a.sats), fee: r.fee }; }
      if (op === 'max') return r.max;
      if (op === 'send') { if (r.failSend > 0) { r.failSend--; throw new Error('refused'); } r.sends.push(a); return { txid: 'tx' + r.sends.length }; }
      throw new Error(op);
    },
  });
  return r;
}
const quiet = (fn) => { const i = console.info, w = console.warn; console.info = console.warn = () => {}; return Promise.resolve(fn()).finally(() => { console.info = i; console.warn = w; }); };

test('fee-aware sizing: sends over minus the quoted fee, so the ark rests at its level', async () => {
  const r = rig({ over: 100_000n, fee: 300n });
  const out = await quiet(() => r.mover.moveDownSoon());
  assert.equal(out.sats, '99700');
  assert.equal(r.quotes.length, 1, 'the fee is quoted first');
  assert.equal(r.quotes[0].sats, '100000');
  assert.equal(r.sends[0].sats, '99700');
  assert.equal(100_000n - BigInt(r.sends[0].sats), 300n, 'the remainder is exactly the fee the ark pays on top');
  assert.equal(r.moved, 1);
});

test('fee-aware sizing: nothing is sent when the fee takes the excess, or the quote is short', async () => {
  let r = rig({ over: 300n, fee: 300n });
  assert.equal(await quiet(() => r.mover.moveDownSoon()), null);
  assert.equal(r.sends.length, 0);
  r = rig({ over: 200n, fee: 900n });
  assert.equal(await quiet(() => r.mover.moveDownSoon()), null);
  assert.equal(r.sends.length, 0);
  r = rig({ quoteShort: true });
  assert.equal(await quiet(() => r.mover.moveDownSoon()), null);
  assert.equal(r.sends.length, 0);
  assert.equal(r.mover.state().fails, 1, 'a quote the ark cannot make is a refusal');
});

test('fee-aware sizing: capped at what the ark can send, and moveOutSats agrees', async () => {
  const r = rig({ over: 100_000n, fee: 300n, max: 50_000n });
  const out = await quiet(() => r.mover.moveDownSoon());
  assert.equal(out.sats, '50000');
  assert.equal(moveOutSats(100_000n, 300n, 50_000n), 50_000n);
  assert.equal(moveOutSats(100_000n, 300n), 99_700n);
  assert.equal(moveOutSats(300n, 300n), 0n);
});

test('nothing above the resting level: no quote, no send', async () => {
  const r = rig({ over: 0n });
  assert.equal(await r.mover.moveDownSoon(), null);
  assert.equal(r.quotes.length, 0);
});

test('payment quiet: skipped while a BTC payment is reviewed and for a minute after', async () => {
  const r = rig();
  r.reviewing = true;
  assert.equal(await r.mover.moveDownSoon(), null, 'reviewing');
  r.t += 10 * MIN;
  assert.equal(await r.mover.moveDownSoon(), null, 'still reviewing, however long');
  assert.equal(r.quotes.length, 0);
  r.reviewing = false; r.mover.notePerson();     // the payment is confirmed or dropped
  r.t += 59_000;
  assert.equal(await r.mover.moveDownSoon(), null, 'within the minute after');
  assert.equal(r.quotes.length, 0);
  r.t += 2_000;
  const out = await quiet(() => r.mover.moveDownSoon());
  assert.ok(out && out.sats === '99700', 'allowed once the quiet has passed');
});

test('payment quiet: a skipped try is not charged against the two-minute spacing or the backoff', async () => {
  const r = rig();
  r.mover.notePerson();
  await r.mover.moveDownSoon();
  assert.equal(r.mover.state().fails, 0);
  r.t += 61_000;                                  // quiet over, well inside two minutes of the skipped try
  assert.ok(await quiet(() => r.mover.moveDownSoon()));
});

test('payment quiet: a person who begins a payment while the quote is asked goes first', async () => {
  const r2 = rig();
  let flipped = false;
  const m = createMoveDown({
    now: () => r2.t, isDefault: async () => true, arkOpen: async () => true, over: async () => 100_000n,
    reviewing: () => flipped, address: async () => 'a', afterMove: async () => {},
    host: async (op) => { if (op === 'quote') { flipped = true; return { fee: 1n }; } if (op === 'max') return 10n ** 9n; r2.sends.push(op); return {}; },
  });
  assert.equal(await m.moveDownSoon(), null);
  assert.equal(r2.sends.length, 0, 'nothing was sent');
  assert.equal(m.state().fails, 0, 'and it is no refusal');
});

test('payment quiet: a failed review or payment ends its hold (cleared review, quiet then runs out)', async () => {
  const r = rig();
  r.reviewing = true; r.mover.notePerson();       // review opened
  r.reviewing = false; r.mover.notePerson();      // it failed: the plan is gone, a minute is noted
  r.t += MIN + 1;
  assert.ok(await quiet(() => r.mover.moveDownSoon()), 'never wedged');
});

test('backoff: a refusal is tried again after 2, 4, 8 ... minutes, at most 60', async () => {
  const r = rig();
  r.failSend = 99;
  const waits = [];
  for (let i = 1; i <= 8; i++) {
    r.t += 61 * MIN;                                // always past any backoff for the probe
    await quiet(() => r.mover.moveDownSoon());
    assert.equal(r.mover.state().fails, i);
    waits.push(r.mover.state().nextAt - r.t);
  }
  assert.deepEqual(waits.map((w) => w / MIN), [2, 4, 8, 16, 32, 60, 60, 60]);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((n) => moveRetryMs(n) / MIN), [2, 4, 8, 16, 32, 60, 60]);
  assert.equal(moveRetryMs(0), 0);
});

test('backoff: no try before the wait is over', async () => {
  const r = rig();
  r.failSend = 2;
  await quiet(() => r.mover.moveDownSoon());      // refusal 1: wait 2 min
  r.t += MOVE_DOWN_EVERY_MS - 1;
  await quiet(() => r.mover.moveDownSoon());
  assert.equal(r.quotes.length, 1);
  r.t += 2;
  await quiet(() => r.mover.moveDownSoon());      // refusal 2: wait 4 min
  assert.equal(r.quotes.length, 2);
  r.t += 3 * MIN;
  await quiet(() => r.mover.moveDownSoon());
  assert.equal(r.quotes.length, 2, 'not after only 3 of the 4 minutes');
  r.t += 1 * MIN + 1;
  const out = await quiet(() => r.mover.moveDownSoon());
  assert.ok(out, 'then it goes');
  assert.equal(r.mover.state().fails, 0, 'a success resets the count');
  assert.equal(r.mover.state().nextAt, 0);
});

test('backoff: a wallet switch and a close reset it', async () => {
  const r = rig();
  r.failSend = 5;
  await quiet(() => r.mover.moveDownSoon());
  r.t += 3 * MIN;
  await quiet(() => r.mover.moveDownSoon());
  assert.equal(r.mover.state().fails, 2);
  r.tag = 'w2'; r.failSend = 0; r.t += 2 * MIN;   // another wallet, inside the first one's wait
  const out = await quiet(() => r.mover.moveDownSoon());
  assert.ok(out, 'the other wallet is not held back by the first one\'s refusals');
  assert.equal(r.mover.state().fails, 0);
  r.failSend = 1; r.t += 3 * MIN;
  await quiet(() => r.mover.moveDownSoon());
  assert.equal(r.mover.state().fails, 1);
  r.mover.reset();                                  // lock / closeWallets
  assert.deepEqual(r.mover.state(), { fails: 0, nextAt: 0, personAt: 0 });
});

function deferred() { let res, rej; const p = new Promise((a, b) => { res = a; rej = b; }); return { p, res, rej }; }
const tick = () => new Promise((r) => setImmediate(r));

test('single flight: two simultaneous calls make at most one move', async () => {
  const r = rig();
  const [a, b] = await quiet(() => Promise.all([r.mover.moveDownSoon(), r.mover.moveDownSoon()]));
  assert.equal(r.sends.length, 1);
  assert.equal([a, b].filter(Boolean).length, 1);
});

test('reset while a quote is slow: the stale move sends nothing and leaves the new session alone', async () => {
  const r = rig();
  const gate = deferred();
  const host = r.mover; void host;
  const slow = createMoveDown({
    now: () => r.t, isDefault: async () => true, arkOpen: async () => true, tag: async () => 'w1',
    over: async () => 100_000n, reviewing: () => false, address: async () => 'a', afterMove: async () => {},
    host: async (op, a) => {
      if (op === 'quote') { r.quotes.push(a); await gate.p; return { fee: 1n }; }
      if (op === 'max') return 10n ** 9n;
      r.sends.push(a); return { txid: 't' };
    },
  });
  const first = quiet(() => slow.moveDownSoon());
  await tick(); await tick();
  slow.reset();
  gate.res();
  assert.equal(await first, null);
  assert.equal(r.sends.length, 0, 'the stale move is cancelled');
  assert.deepEqual(slow.state(), { fails: 0, nextAt: 0, personAt: 0 });
});

test('reset: a stale failure does not clobber the new session\'s lock or backoff', async () => {
  const r = rig();
  const gate = deferred();
  let n = 0;
  const m = createMoveDown({
    now: () => r.t, isDefault: async () => true, arkOpen: async () => true, tag: async () => 'w1',
    over: async () => 100_000n, reviewing: () => false, address: async () => 'a', afterMove: async () => {},
    host: async (op) => {
      if (op === 'quote') { if (n++ === 0) { await gate.p; throw new Error('old'); } return { fee: 1n }; }
      if (op === 'max') return 10n ** 9n;
      r.sends.push(op); return { txid: 't' };
    },
  });
  const old = quiet(() => m.moveDownSoon());
  await tick(); await tick();
  m.reset();
  const fresh = quiet(() => m.moveDownSoon());     // the new session takes the lock
  await tick(); await tick();
  gate.res();
  await old;
  assert.equal(m.state().fails, 0, 'the old failure is not counted');
  assert.equal(m.state().nextAt, 0);
  assert.ok(await fresh, 'the new session moves');
  assert.equal(r.sends.length, 1);
});

test('duringPayment: a payment longer than a minute blocks the move for all of it and a minute after (even if it throws)', async () => {
  for (const fails of [false, true]) {
    const r = rig();
    const gate = deferred();
    const pay = r.mover.duringPayment(async () => { await gate.p; if (fails) throw new Error('boom'); }).catch(() => {});
    for (const dt of [30_000, 30_000, 30_000]) {   // 90 s in all
      r.t += dt;
      assert.equal(await r.mover.moveDownSoon(), null, 'blocked while in flight');
    }
    assert.equal(r.quotes.length, 0);
    gate.res(); await pay;
    r.t += 59_000;
    assert.equal(await r.mover.moveDownSoon(), null, 'blocked within the minute after');
    r.t += 2_000;
    assert.ok(await quiet(() => r.mover.moveDownSoon()), 'allowed after');
  }
});

test('duringPayment: overlapping payments block until both end, and a minute more', async () => {
  const r = rig();
  const g1 = deferred(), g2 = deferred();
  const p1 = r.mover.duringPayment(() => g1.p), p2 = r.mover.duringPayment(() => g2.p);
  r.t += 5 * MIN;
  g1.res(); await p1;
  r.t += 5 * MIN;
  assert.equal(await r.mover.moveDownSoon(), null, 'one still runs');
  g2.res(); await p2;
  r.t += 59_000;
  assert.equal(await r.mover.moveDownSoon(), null);
  r.t += 2_000;
  assert.ok(await quiet(() => r.mover.moveDownSoon()));
  assert.equal(r.quotes.length, 1);
});

test('quote fee: missing or negative is a refusal, not a move of the unreduced amount', async () => {
  for (const fee of [undefined, null, -1n, 'x', '', '   ', false, true, 1.5, Number.NaN]) {
    const r = rig();
    r.fee = fee;
    assert.equal(await quiet(() => r.mover.moveDownSoon()), null);
    assert.equal(r.sends.length, 0);
    assert.equal(r.mover.state().fails, 1);
    assert.ok(r.mover.state().nextAt > r.t);
  }
});
