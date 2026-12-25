// Trades started in the popup's Trade tab go on while the popup is closed (sequentia-extension#94).
//
// The popup's own engine (vendor/user-trade.js, unchanged) runs in the background over the popup's
// own records (src/trade-follow.js), passes are scheduled and every command of theirs is answered
// by the service worker only for the wallet they were started for (src/bg-trades.js), and the popup
// and the background never move one wallet's trades on at the same time (the follow lock).
// Here the real follower, the real conductor and the real engine run over one store and one lock
// manager, as the popup, the offscreen document and the service worker share them; every message
// between them goes through JSON, as extension messages do. What is faked is what lies beyond: the
// leaf library and the Bitcoin ark of each wallet, a maker, and the clock of the scheduler.
//   node --test test/bg-trade-follow.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/chrome-stub.mjs';
import { createEngine, MAKER_COMPLETE_MS, forbiddenIn, spentElsewhere, acceptRefusalGone } from '../vendor/user-trade.js';
import { FOLLOW_SLOW_MS } from '../vendor/user-composer.js';
import { makeFollower, backgroundDeps, holdFollow, popupEngine, askThrough, followLock, tradesKey, FOLLOW_FAST_MS } from '../src/trade-follow.js';
import { makeConductor, answerWire, PASS_FAST_MS, PASS_SLOW_MS } from '../src/bg-trades.js';
import { WALLET_STOPPED, WALLET_STOPPED_CODE, isWalletStopped, walletStopped } from '../src/wallet-stopped.js';
import { toWire, fromWire } from '../src/wire.js';
import { fakeLocks } from './helpers/fake-locks.mjs';

const AA = 'aa'.repeat(32), BB = 'bb'.repeat(32);
const MAKER = 'https://maker.example';
const wire = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const tick = () => new Promise((r) => setImmediate(r));
const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
function deferred() { let open; const p = new Promise((r) => { open = r; }); return { p, open }; }
async function until(f, what = 'the condition') {
  for (let i = 0; i < 500; i++) { if (f()) return; await new Promise((r) => setTimeout(r, 2)); }
  throw new Error('timed out waiting for ' + what);
}

function memStore() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); }, m };
}

// One wallet's leaf library, as its host holds it open: its swaps, coins and receives, and every
// command it ran. `holds[command]`: that command waits on the deferred once.
function library(tag) {
  const L = { tag, swaps: new Map(), coins: [], receives: {}, info: { server_info: { depth_limit: 10 }, anchor_depth: 1 }, holds: {}, asked: [], posted: null };
  L.answer = async (command, args) => {
    L.asked.push(command);
    const h = L.holds[command];
    if (h) { delete L.holds[command]; await h.p; }
    switch (command) {
      case 'sync': return { ok: true };
      case 'info': return L.info;
      case 'swaps': return [...L.swaps.values()].map((s) => ({ swap: s.swap, state: s.state, role: 'taker' }));
      // The maker completed once it had the acceptance: the mailbox brings it.
      case 'mailbox': for (const s of L.swaps.values()) if (s.completing && s.handedOver) s.state = 'done'; return {};
      case 'coins': return L.coins.map((c) => ({ ...c }));
      case 'participations': return [];
      case 'swap_cancel': { const s = L.swaps.get(args.swap); if (s) s.state = 'cancelled'; return { cancelled: true }; }
      case 'lightning_receives': return JSON.parse(JSON.stringify(L.receives));
      case 'lightning_receive_ready': return { ready: true };
      case 'lightning_post_preimage': L.posted = { ...args }; return { ok: true };
      case 'lightning_receive_preimage': {
        const r = L.receives[args.hash];
        if (r) { r.state = 'received'; r.leaf = 'L2'; L.coins.push({ leaf_id: 'L2', asset: BB, value: '50', state: 'live', hops: 0 }); }
        return { ok: true };
      }
      default: throw Object.assign(new Error('refused: no such command ' + command), { kind: 'refused' });
    }
  };
  return L;
}

// One wallet's Bitcoin ark, its Lightning as the trade engine asks it (vendor/btc-ark.js lightning()).
function lightning(tag) {
  const B = { tag, paid: [], invoices: { 'inv-old': 60, 'inv-new': 3600 } };
  B.call = async (method, arg) => {
    switch (method) {
      case 'decode': return { payment_hash: 'H1', sats: 1000, expires_at: Math.floor(Date.now() / 1000) + B.invoices[arg], min_final_cltv: 18 };
      case 'payRoute': return { fee: 10n, delay: 40 };
      case 'payStatus': return B.paid.length ? { state: 'complete', preimage: 'P1' } : { state: 'none' };
      case 'pay': B.paid.push(arg.invoice); return { state: 'complete', preimage: 'P1' };
      case 'invoiceStatus': return { status: 'unknown' };
      case 'cancelInvoice': return true;
      default: throw new Error('no such method ' + method);
    }
  };
  return B;
}

const ticket = (pay = AA, receive = BB) => ({ payAsset: pay, receiveAsset: receive, amountIn: '100', amountOut: '50', fees: [] });
// A trade with a maker's offer, as the popup's engine wrote it once the acceptance was signed.
function makerTrade(id, swap, { sentAt = Date.now() - 5000 } = {}) {
  return { id, at: sentAt - 1000, state: 'sent', source: 'leaf-maker', swap, maker: MAKER, accept: { swap, sig: 'ab' }, sentAt,
    ticket: ticket(), before: [], settleTargets: [{ asset: BB, value: '50', fee: '1' }] };
}
// A purchase with BTC, its asset held under the hash, its BTC not paid yet, the maker's invoice
// running out within minutes.
function btcPurchase(id, { sentAt = Date.now() - 1000 } = {}) {
  return { id, at: sentAt - 60_000, state: 'sent', source: 'btc-gateway', dir: 'buy', paying: true, swap: 'b1', maker: MAKER, hash: 'H1',
    invoiceBtc: 'inv-old', invoiceX: 'lnx', sats: '1000', minFinalCltv: 18, routeFee: '10', routeDelay: 40, receiveAsset: BB, claimed: true,
    settleTargets: [{ asset: BB, value: '50', fee: '1' }], ticket: ticket('BTC', BB), before: [], sentAt, waitingSince: sentAt - 30_000 };
}

// The extension as the trades see it: the service worker (W.sw, the real conductor), the offscreen
// follower (W.follower, the real one), the popup's localStorage (W.store) and the locks every page
// shares (W.locks). W.tag is the wallet open now; W.host the wallet whose library and ark the
// offscreen hosts hold open.
function world({ tags = ['wA'] } = {}) {
  const W = {
    unlocked: true, tag: tags[0], host: tags[0], server: 'https://op.example', popupOpen: false,
    libs: {}, lns: {}, maker: {}, store: memStore(), locks: fakeLocks(),
    sent: [], fetched: [], changed: [], timers: [], inFlight: { background: 0, popup: 0 }, overlap: false,
  };
  for (const t of tags) { W.libs[t] = library(t); W.lns[t] = lightning(t); }
  // Every command that reached a wallet, and who asked it.
  // W.hostStore: the store the leaf host holds, when it is not the one of its tag (W.host).
  W.run = async (by, command, args) => {
    const store = W.hostStore || W.host;
    W.sent.push({ wallet: store, by, command });
    W.inFlight[by]++;
    if (W.inFlight.background && W.inFlight.popup) W.overlap = true;
    try { return wire(await W.libs[store].answer(command, args)); } finally { W.inFlight[by]--; }
  };
  W.fetch = async (url, init, by = 'background') => {
    const body = init && init.body ? JSON.parse(init.body) : null;
    W.fetched.push({ url: url.replace(MAKER, ''), swap: body && body.swap, by, wallet: W.tag });
    let j = {};
    if (url === MAKER + '/v1/accept') {
      j = { state: W.maker[body.swap] || 'accepted' };
      const s = W.libs[W.tag] && W.libs[W.tag].swaps.get(body.swap);
      if (s && j.state === 'done') s.handedOver = true;
    }
    else if (url === MAKER + '/v1/btc/invoice') j = { invoice: 'inv-new' };
    return { ok: true, status: 200, json: async () => j };
  };
  W.io = {
    unlocked: async () => W.unlocked,
    walletTag: async () => W.tag,
    operator: async () => (W.server ? { server: W.server } : null),
    pass: async (wallet) => wire(await W.follower.pass(wire(wallet))),
    tellStop: async () => { W.follower.stop(); },
    // As src/leaves.js runUser: the wallet named must be the one open, the guard is asked last, and
    // the host runs the command only in the store of the wallet named (offscreen-leaves.js).
    leaf: async (command, args, { tag, guard }) => {
      if (!W.unlocked) throw new Error('the wallet is locked');
      if (tag !== W.tag) throw walletStopped();
      await tick();
      if (guard && !guard()) throw walletStopped();
      if (tag !== W.host) throw walletStopped();
      return await W.run('background', command, args);
    },
    ark: async (method, args, { tag, guard }) => {
      if (!W.unlocked || tag !== W.tag) throw walletStopped();
      await tick();
      if (guard && !guard()) throw walletStopped();
      if (tag !== W.host) throw walletStopped();
      W.sent.push({ wallet: W.host, by: 'background', command: 'ark.' + method });
      return toWire(await W.lns[W.host].call(method, fromWire(args)));
    },
    context: async () => ({ ark: true, held: {}, vesting: [], prices: {} }),
    btcAtAddress: async () => '0',
    btcMove: () => {}, prepare: () => {},
    changed: (tag, what) => { W.changed.push({ tag, ...what }); },
    popupOpen: () => W.popupOpen,
    token: (() => { let n = 0; return () => 'token-' + (++n); })(),
    setTimeout: (f, ms) => { const t = { f, ms }; W.timers.push(t); return t; },
    clearTimeout: (t) => { const i = W.timers.indexOf(t); if (i >= 0) W.timers.splice(i, 1); },
  };
  W.sw = makeConductor(W.io);
  // The offscreen document's commands go to whichever service worker runs now, through JSON.
  const ask = askThrough(async (msg) => wire(await answerWire(W.sw, wire(msg))));
  W.follower = makeFollower({
    createEngine, ask, locks: W.locks,
    depsOf: (wallet, askFor) => backgroundDeps(wallet, { ask: askFor, store: W.store, locks: W.locks, fetchFn: (u, i) => W.fetch(u, i, 'background') }),
  });
  // A new service worker over the same offscreen document: a new epoch, new tokens.
  W.restart = () => { W.sw = makeConductor(W.io); return W.sw; };
  // The scheduler's next pass, run now.
  W.fire = async () => {
    const t = W.timers.shift();
    assert.ok(t, 'a pass was scheduled');
    t.f();
    await until(() => !W.sw.state().running, 'the pass');
    return t.ms;
  };
  W.records = (tag = W.tag) => JSON.parse(W.store.getItem(tradesKey(tag)) || '[]');
  W.rec = (id, tag = W.tag) => W.records(tag).find((r) => r.id === id);
  W.put = (tag, recs) => W.store.setItem(tradesKey(tag), JSON.stringify(recs));
  return W;
}

// The popup's composer engine over the same store: its commands go to the wallet as `default.leaf`
// and `default.ark` take them (the service worker runs them for the open wallet named), its maker
// calls are its own.
function popupSide(W, tag = W.tag) {
  const engine = createEngine({
    leaves: { command: (command, args) => (W.tag === tag && W.unlocked ? W.run('popup', command, args) : Promise.reject(walletStopped())) },
    fetchJson: async (url, init) => { const r = await W.fetch(url, init, 'popup'); return r.json(); },
    makers: () => [MAKER], relayBook: async () => [], admitted: async () => ({ pairs: { chains: {} }, genesis: null }),
    btc: { call: () => { throw new Error('unused'); } }, onchain: null,
    store: W.store, tag: () => tag, locks: W.locks,
  });
  return engine;
}

function settleWorld(W, tag = W.tag) {
  const L = W.libs[tag];
  L.swaps.set('s1', { swap: 's1', state: 'accepted', completing: true });
  L.swaps.set('s2', { swap: 's2', state: 'accepted' });
  L.coins.push({ leaf_id: 'L1', asset: BB, value: '50', state: 'live', hops: 0 });
  L.receives.H1 = { state: 'held' };
  W.maker.s1 = 'done';
  W.maker.s2 = 'accepted';
}

test('a trade started in the popup goes on once the popup closes: handed over, settled, returned; a purchase\'s invoice renewed, paid once, handed over, settled', async () => {
  const W = world();
  settleWorld(W);
  // What the popup's composer wrote: a trade the maker completes, one whose maker never does, and a
  // purchase with BTC whose maker's invoice runs out in a minute.
  W.put('wA', [makerTrade('t1', 's1'), makerTrade('t2', 's2', { sentAt: Date.now() - MAKER_COMPLETE_MS - 60_000 }), btcPurchase('t3')]);

  // The popup is open, its composer following: a pass moves nothing and asks nothing.
  const popup = holdFollow(W.locks, 'wA');
  await tick();
  assert.equal(popup.held, true);
  W.popupOpen = true;
  // The person unlocked in the popup, and confirmed a trade there.
  let r = await W.sw.kick('unlock');
  assert.equal(r.why, 'held');
  r = await W.sw.kick('trade-start');
  assert.equal(r.why, 'held');
  assert.equal(r.open, 3);
  assert.deepEqual(W.sent, []);
  assert.deepEqual(W.timers.map((t) => t.ms), [PASS_SLOW_MS], 'looked at again, slowly, while the popup is open');

  // The popup closes: its lock is let go of, and the service worker kicks at once.
  popup.release(); W.popupOpen = false;
  await tick();
  r = await W.sw.kick('popup-closed');
  assert.equal(r.ran, true);
  assert.equal(r.why, 'done');
  assert.equal(r.moved, 3);
  assert.equal(W.timers.length, 1, 'one pass scheduled, not two');

  // t1: its acceptance handed over again to the maker, which completed: settled.
  assert.ok(W.fetched.some((f) => f.url === '/v1/accept' && f.swap === 's1' && f.by === 'background'), 'the acceptance handed over');
  assert.equal(W.rec('t1').state, 'settled');
  // t2: the maker never completed within MAKER_COMPLETE_MS: the coins taken back, returned.
  assert.equal(W.rec('t2').state, 'returned');
  assert.equal(W.libs.wA.swaps.get('s2').state, 'cancelled');
  // t3: the maker's invoice renewed, the BTC paid once with the new one, the preimage handed to the
  // operator, the asset claimed and settled.
  assert.ok(W.fetched.some((f) => f.url === '/v1/btc/invoice' && f.swap === 'b1'), 'the invoice renewed');
  assert.deepEqual(W.lns.wA.paid, ['inv-new']);
  assert.deepEqual(W.libs.wA.posted, { hash: 'H1', preimage: 'P1' });
  const t3 = W.rec('t3');
  assert.equal(t3.invoiceBtc, 'inv-new');
  assert.equal(t3.state, 'settled');
  // Each change said to an open popup of this wallet, and only of this one.
  assert.deepEqual([...new Set(W.changed.map((c) => c.tag))], ['wA']);
  assert.deepEqual(W.changed.filter((c) => c.state !== 'sent').map((c) => [c.id, c.state]).sort(), [['t1', 'settled'], ['t2', 'returned'], ['t3', 'settled']]);
  // Every command was this wallet's.
  assert.deepEqual([...new Set(W.sent.map((s) => s.wallet))], ['wA']);

  // The next pass at the composer's own pace; the BTC is never paid twice.
  assert.equal(await W.fire(), PASS_FAST_MS);
  assert.deepEqual(W.lns.wA.paid, ['inv-new']);
  assert.equal(W.rec('t3').swapWatchDone, true, 'the purchase is done with');
});

test('the popup reopening mid-pass takes over after the trade in hand: no trade is moved on by both, nor by two at once', async () => {
  const W = world();
  settleWorld(W);
  W.maker.s2 = 'done';
  W.libs.wA.swaps.get('s2').completing = true;
  W.put('wA', [makerTrade('t1', 's1'), makerTrade('t2', 's2')]);
  // The background pass is held up inside its first trade.
  const held = deferred();
  W.libs.wA.holds.swaps = held;
  const pass = W.sw.kick('boot');
  await until(() => W.libs.wA.asked.includes('swaps'), 'the pass to reach the library');

  // The popup opens and its composer mounts: it asks for the follow lock, which the pass holds.
  const engine = popupSide(W);
  const hold = holdFollow(W.locks, 'wA');
  const pe = popupEngine(engine, { hold, life: { alive: true } });
  await tick();
  assert.equal(hold.held, false);
  // The composer's follow meanwhile moves nothing.
  assert.deepEqual(await pe.resume(), []);
  assert.equal(W.sent.filter((s) => s.by === 'popup').length, 0);

  // The pass finishes the trade in hand, sees the popup waiting, and lets go before the next.
  held.open();
  const r = await pass;
  assert.equal(r.why, 'yielded');
  assert.equal(r.moved, 1);
  assert.equal(W.rec('t1').state, 'settled');
  assert.equal(W.rec('t2').state, 'sent', 'the background did not touch t2');
  await until(() => hold.held, 'the popup to hold the lock');

  // From here the popup follows: t2 moves on by the popup alone, and a pass meanwhile moves nothing.
  const before = W.sent.length;
  const again = await W.sw.kick('alarm');
  assert.equal(again.why, 'held');
  assert.equal(W.sent.length, before);
  await pe.resume();
  assert.equal(W.rec('t2').state, 'settled');
  assert.deepEqual(W.fetched.filter((f) => f.url === '/v1/accept').map((f) => [f.swap, f.by]), [['s1', 'background'], ['s2', 'popup']]);
  assert.equal(W.overlap, false, 'the popup and the background never asked the wallet at the same time');
  hold.release();
});

test('a lock halts the background at once: nothing is asked, signed or handed over after it, and the trade stays as it was until the wallet is open again', async () => {
  const W = world();
  settleWorld(W);
  W.put('wA', [makerTrade('t1', 's1'), btcPurchase('t3')]);
  const held = deferred();
  W.libs.wA.holds.swaps = held;
  const pass = W.sw.kick('boot');
  await until(() => W.libs.wA.asked.includes('swaps'), 'the pass to reach the library');
  const sentBefore = W.sent.length, fetchedBefore = W.fetched.length;

  // doLock: the follow stopped first, then the wallet locked.
  W.sw.stop('lock');
  W.unlocked = false;
  held.open();
  const r = await pass;
  assert.equal(r.why, 'stopped');
  assert.equal(W.sent.length, sentBefore, 'no command reached the wallet after the lock');
  assert.equal(W.fetched.length, fetchedBefore, 'nothing was handed to the maker after the lock');
  assert.deepEqual(W.lns.wA.paid, [], 'no BTC paid');
  assert.equal(W.libs.wA.posted, null, 'no preimage handed over');
  assert.equal(W.rec('t1').state, 'sent');
  assert.equal(W.rec('t3').state, 'sent');
  assert.deepEqual(W.timers, [], 'nothing scheduled');
  // Locked, a kick (the alarm) follows nothing.
  assert.equal((await W.sw.kick('alarm')).why, 'no-wallet');
  assert.equal(W.sent.length, sentBefore);

  // Unlocked again: the trades go on from their records.
  W.unlocked = true;
  const r2 = await W.sw.kick('unlock');
  assert.equal(r2.why, 'done');
  assert.equal(W.rec('t1').state, 'settled');
  assert.equal(W.rec('t3').state, 'settled');
  assert.deepEqual(W.lns.wA.paid, ['inv-new']);
});

test('another wallet, the wallet removed, or its operator changed: not one command of the wallet before reaches the next, nor its own wallet again', async () => {
  const W = world({ tags: ['wA', 'wB'] });
  settleWorld(W, 'wA');
  settleWorld(W, 'wB');
  W.put('wA', [makerTrade('a1', 's1'), btcPurchase('a3')]);
  W.put('wB', [makerTrade('b1', 's1')]);
  const held = deferred();
  W.libs.wA.holds.swaps = held;
  const pass = W.sw.kick('boot');
  await until(() => W.libs.wA.asked.includes('swaps'), 'the pass to reach the library');
  const old = W.follower.wallet();
  const sentBefore = W.sent.length;

  // A wallet made (create): the follow stopped, wallet B open, the hosts restarted with B.
  W.sw.stop('wallet');
  W.tag = 'wB'; W.host = 'wB';
  held.open();
  assert.equal((await pass).why, 'stopped');
  assert.equal(W.sent.length, sentBefore, 'nothing of A\'s pass reached B\'s wallet');
  assert.deepEqual(W.libs.wB.asked, []);
  assert.deepEqual(W.lns.wB.paid, []);
  assert.deepEqual(W.records('wA').map((r) => r.state), ['sent', 'sent'], 'A\'s trades as they were');

  // A late command of A's pass, with A's token: refused, unsent.
  for (const op of ['leaf', 'ark', 'check', 'btcMove', 'prepare', 'changed']) {
    const a = wire(await answerWire(W.sw, { op, wallet: old, command: 'coins', method: 'pay', args: {} }));
    assert.equal(a.ok, false, op);
    assert.equal(a.error.code, WALLET_STOPPED_CODE, op);
  }
  assert.equal(W.sent.length, sentBefore);

  // B's pass follows B's trades, in B's wallet, and says them only for B.
  W.changed.length = 0;
  const rb = await W.sw.kick('unlock');
  assert.equal(rb.why, 'done');
  assert.equal(W.rec('b1', 'wB').state, 'settled');
  assert.deepEqual([...new Set(W.sent.slice(sentBefore).map((s) => s.wallet))], ['wB']);
  assert.deepEqual([...new Set(W.changed.map((c) => c.tag))], ['wB']);
  assert.deepEqual(W.records('wA').map((r) => r.state), ['sent', 'sent'], 'A\'s trades untouched');
  assert.notEqual(W.follower.wallet().token, old.token);

  // Another wallet open with no stop through here (defence in depth): B's token is refused all the same.
  const bWallet = W.follower.wallet();
  W.tag = 'wA'; W.host = 'wA';
  const late = wire(await answerWire(W.sw, { op: 'leaf', wallet: bWallet, command: 'coins', args: {} }));
  assert.equal(late.error.code, WALLET_STOPPED_CODE);

  // Its operator changed: what was started through the one before is refused.
  const aNow = await W.sw.walletNow();
  W.server = 'https://other-operator.example';
  const viaOld = wire(await answerWire(W.sw, { op: 'leaf', wallet: { tag: aNow.tag, token: aNow.token }, command: 'coins', args: {} }));
  assert.equal(viaOld.error.code, WALLET_STOPPED_CODE);

  // The wallet removed: no vault, nothing unlocked, no operator: no pass, nothing answered.
  W.sw.stop('remove');
  W.unlocked = false; W.server = null;
  const sent = W.sent.length;
  assert.equal((await W.sw.kick('alarm')).why, 'no-wallet');
  assert.equal(W.sent.length, sent);
  assert.equal(W.follower.wallet(), null, 'the offscreen follower let its engine go');
});

test('a service worker that restarts mid-trade picks its trades up for the wallet open and unlocked; locked, it follows nothing', async () => {
  const W = world();
  settleWorld(W);
  W.put('wA', [makerTrade('t1', 's1')]);
  const held = deferred();
  W.libs.wA.holds.swaps = held;
  const first = W.sw.kick('boot');
  await until(() => W.libs.wA.asked.includes('swaps'), 'the pass to reach the library');

  // The service worker dies and starts again; the offscreen document and its pass live on.
  const sw2 = W.restart();
  // Its boot kick while the old pass still holds the lock: nothing moved twice, looked at again soon.
  const early = await sw2.kick('boot');
  assert.equal(early.why, 'held');
  assert.deepEqual(W.timers.map((t) => t.ms), [PASS_FAST_MS]);
  // The old pass's next command reaches the new service worker with the old token: refused.
  const sent = W.sent.length;
  held.open();
  assert.equal((await first).why, 'stopped');
  assert.equal(W.sent.length, sent, 'the old pass asked nothing more');
  assert.ok(!W.fetched.some((f) => f.url === '/v1/accept'), 'nor handed anything over');
  assert.equal(W.rec('t1').state, 'sent');
  // The scheduled pass of the new service worker picks the trade up where its record left it.
  await W.fire();
  assert.equal(W.rec('t1').state, 'settled');

  // Started again while locked: nothing followed, and the offscreen follower is let go of.
  W.put('wA', [...W.records('wA'), makerTrade('t9', 's2')]);
  W.unlocked = false;
  const sw3 = W.restart();
  const sentNow = W.sent.length;
  assert.equal((await sw3.kick('boot')).why, 'no-wallet');
  await sw3.stop('locked');
  assert.equal(W.follower.wallet(), null);
  assert.equal(W.sent.length, sentNow);
  assert.equal(W.rec('t9').state, 'sent');
});

test('after a stop nothing is followed until the wallet is open again: a wallet made changes its phrase before its tag', async () => {
  const W = world({ tags: ['wA', 'wB'] });
  settleWorld(W, 'wA');
  settleWorld(W, 'wB');
  W.put('wA', [makerTrade('a1', 's1'), btcPurchase('a3')]);
  W.put('wB', [makerTrade('b1', 's1')]);
  // A service worker just started follows nothing before the wallet is open in it.
  assert.equal((await W.sw.kick('alarm')).why, 'no-wallet');
  assert.deepEqual(W.sent, []);

  // 'create': the vault is B's (the unlocked phrase B's) and the follow stopped; the open wallet's tag
  // is still A's until B opens, and a leaf host started meanwhile holds B's store under A's tag.
  W.sw.stop('wallet');
  W.hostStore = 'wB';
  for (const why of ['alarm', 'timer', 'popup-closed', 'trade-start']) assert.equal((await W.sw.kick(why)).why, 'no-wallet', why);
  const guess = wire(await answerWire(W.sw, { op: 'leaf', wallet: { tag: 'wA', token: 'token-1' }, command: 'coins', args: {} }));
  assert.equal(guess.error.code, WALLET_STOPPED_CODE);
  assert.deepEqual(W.sent, [], 'nothing of A\'s trades ran in B\'s store');
  assert.deepEqual(W.lns.wB.paid, []);
  assert.deepEqual(W.records('wA').map((r) => r.state), ['sent', 'sent']);

  // B open (its tag kept, the host started under it), then afterUnlock's kick: B's trades alone.
  W.tag = 'wB'; W.host = 'wB'; W.hostStore = null;
  assert.equal((await W.sw.kick('unlock')).why, 'done');
  assert.equal(W.rec('b1', 'wB').state, 'settled');
  assert.deepEqual([...new Set(W.sent.map((x) => x.wallet))], ['wB']);
  assert.deepEqual(W.records('wA').map((r) => r.state), ['sent', 'sent']);
});

test('the wallet stopped is never read as the library\'s refusal: the trade waits, where a refusal returns it', async () => {
  // The words, and nothing the engine reads as a refusal or a spent coin.
  const e = walletStopped();
  assert.deepEqual(forbiddenIn(WALLET_STOPPED), []);
  assert.notEqual(e.kind, 'refused');
  assert.doesNotMatch(e.message, /^refused\b|double_spend|holds no lock|Scan already in progress|changed since it was shown|depth_limit|is spent/i);
  assert.equal(spentElsewhere(e, ['x'.repeat(64)]), false);
  assert.ok(isWalletStopped(e) && isWalletStopped({ code: WALLET_STOPPED_CODE }) && isWalletStopped({ message: WALLET_STOPPED }));
  // Through the message boundary it is the same.
  const back = askThrough(async () => wire({ ok: false, error: { message: WALLET_STOPPED, code: WALLET_STOPPED_CODE } }));
  await assert.rejects(back({ tag: 'w', token: 't' }, 'leaf', {}), (x) => isWalletStopped(x) && x.kind === 'stopped');

  // A purchase waiting on the maker's lock: the wallet stopped, it keeps waiting; the library's own
  // refusal returns it, nothing paid.
  const waitingOn = (failure) => {
    const store = memStore();
    store.setItem(tradesKey('w'), JSON.stringify([{ ...btcPurchase('p'), state: 'waiting', leg: 'htlc-2', paying: false }]));
    const engine = createEngine({
      leaves: { command: async (c) => { if (c === 'lock_ready') throw failure(); if (c === 'lightning_receives') return {}; return {}; } },
      fetchJson: async () => ({}), makers: () => [], btc: { cancelInvoice: async () => true }, store, tag: () => 'w',
    });
    return { engine, rec: () => JSON.parse(store.getItem(tradesKey('w')))[0] };
  };
  const stopped = waitingOn(() => walletStopped());
  await stopped.engine.advance(stopped.rec());
  assert.equal(stopped.rec().state, 'waiting');
  const refused = waitingOn(() => Object.assign(new Error('refused: no such lock'), { kind: 'refused' }));
  await refused.engine.advance(refused.rec());
  assert.equal(refused.rec().state, 'returned');
});

test('the popup\'s claim: held while its composer is open, let go of on a lock or another wallet, and its composer silent after', async () => {
  const locks = fakeLocks();
  // Let go of before it was even held: never held, and a pass runs.
  const pass = locks.request(followLock('w'), async () => { await tick(); await tick(); return 'pass'; });
  const early = holdFollow(locks, 'w');
  early.release();
  assert.equal(await pass, 'pass');
  await tick();
  assert.equal(early.held, false);
  assert.equal(locks.isHeld(followLock('w')), false);

  // Held, told once; another wallet's lock is another lock.
  let told = 0;
  const h = holdFollow(locks, 'w', { onHeld: () => told++ });
  await tick();
  assert.equal(h.held, true);
  assert.equal(told, 1);
  const other = holdFollow(locks, 'v');
  await tick();
  assert.equal(other.held, true);
  h.release(); other.release();
  await tick();
  assert.equal(locks.isHeld(followLock('w')), false);

  // The composer's engine: moves on only while held; once let go of, it draws and moves nothing.
  const calls = [];
  const engine = { records: () => [{ id: 'x' }], resume: async () => { calls.push('resume'); return ['x']; }, advance: async (r) => { calls.push('advance'); return r; },
    confirm: async () => { calls.push('confirm'); return { id: 'n' }; }, quote: async () => ({ ok: false }) };
  const life = { alive: true };
  const hold = { held: false };
  const started = [];
  const pe = popupEngine(engine, { hold, life, started: () => started.push(1) });
  assert.deepEqual(await pe.resume(), []);
  hold.held = true;
  assert.deepEqual(await pe.resume(), ['x']);
  assert.deepEqual(await pe.confirm({}, {}), { id: 'n' });
  assert.equal(started.length, 2, 'the service worker told when the trade starts, and once it is sent');
  life.alive = false;
  assert.deepEqual(pe.records(), []);
  assert.deepEqual(await pe.resume(), []);
  await assert.rejects(pe.confirm({}, {}), (x) => isWalletStopped(x));
  assert.deepEqual(calls, ['resume', 'confirm']);
});

test('a background pass reads the popup\'s own records under the engine\'s own key, and keeps to the composer\'s pace', async () => {
  const asked = [];
  const engine = createEngine({ leaves: { command: async () => ({}) }, store: { getItem: (k) => { asked.push(k); return null; }, setItem() {} }, tag: () => 'abc123' });
  engine.records();
  assert.deepEqual(asked, [tradesKey('abc123')]);
  assert.equal(PASS_FAST_MS, FOLLOW_FAST_MS);
  assert.equal(PASS_SLOW_MS, FOLLOW_SLOW_MS);
  // The popup's own pace for a trade just sent (user-composer.js `ctx.followMs || 4000`).
  assert.match(read('vendor/user-composer.js'), /followFast\(openRecs\) \? \(ctx\.followMs \|\| 4000\)/);
});

test('runUser and arkLightning send a trade\'s command only for the wallet named, and only while its guard holds', async () => {
  const leaves = await import('../src/leaves.js');
  const dm = await import('../src/default-mode.js');
  const sentMsgs = [];
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    sentMsgs.push(msg);
    if (msg.scope === 'oln' && msg.op === 'hello') return { version: '0.0.0-test' };
    if (msg.scope === 'leaf' && msg.op === 'status') return { ok: true, value: { open: true, scan: null } };
    if (msg.scope === 'leaf') return { ok: true, value: { result: 'ran' } };
    if (msg.scope === 'ark') return { ok: true, value: 'paid' };
    return undefined;
  };
  await chrome.storage.local.set({ 'ext.walletTag': 'wA', 'ext.leaves.byWallet': { wA: { server: 'https://op.example' } } });
  await chrome.storage.session.set({ 'ext.session.mnemonic': 'abandon abandon' });
  const runs = () => sentMsgs.filter((m) => m.scope === 'leaf' && m.op === 'run');
  const lns = () => sentMsgs.filter((m) => m.scope === 'ark' && m.op === 'ln');

  await assert.rejects(leaves.runUser('coins', {}, { tag: 'wB' }), (e) => isWalletStopped(e));
  await assert.rejects(leaves.runUser('coins', {}, { tag: 'wA', guard: () => false }), (e) => isWalletStopped(e));
  assert.equal(runs().length, 0, 'nothing sent');
  assert.equal(await leaves.runUser('coins', {}, { tag: 'wA', guard: () => true }), 'ran');
  assert.equal(runs()[0].args.tag, 'wA', 'the host is told which wallet it is for');
  assert.equal(await leaves.runUser('coins'), 'ran');
  assert.equal(runs()[1].args.tag, 'wA', 'every command retains its wallet');

  await assert.rejects(dm.arkLightning('pay', {}, { tag: 'wB' }), (e) => isWalletStopped(e));
  await assert.rejects(dm.arkLightning('pay', {}, { tag: 'wA', guard: () => false }), (e) => isWalletStopped(e));
  assert.equal(lns().length, 0, 'nothing paid');
  assert.equal(await dm.arkLightning('pay', {}, { tag: 'wA', guard: () => true }), 'paid');
  assert.equal(lns()[0].args.tag, 'wA');
  // Locked: refused, unsent.
  await chrome.storage.session.remove('ext.session.mnemonic');
  await assert.rejects(dm.arkLightning('pay', {}, { tag: 'wA' }), (e) => isWalletStopped(e));
  await assert.rejects(leaves.runUser('coins', {}, { tag: 'wA' }), /locked/);
  assert.equal(lns().length, 1);
  assert.equal(runs().length, 2);

  // A host open under another wallet's tag than the one open now is started again under this one's.
  await chrome.storage.session.set({ 'ext.session.mnemonic': 'abandon abandon' });
  let hostTag = 'wZ';
  const starts = [];
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    if (msg.scope === 'oln' && msg.op === 'hello') return { version: '0.0.0-test' };
    if (msg.scope === 'leaf' && msg.op === 'status') return { ok: true, value: { open: true, tag: hostTag, scan: null } };
    if (msg.scope === 'leaf' && msg.op === 'start') { starts.push(msg.args.tag); hostTag = msg.args.tag; return { ok: true, value: { created: false } }; }
    if (msg.scope === 'leaf') return { ok: true, value: { result: msg.args.tag === hostTag ? 'ran' : 'refused' } };
    return undefined;
  };
  assert.equal(await leaves.runUser('coins', {}, { tag: 'wA' }), 'ran');
  assert.deepEqual(starts, ['wA']);
  assert.equal(await leaves.runUser('coins', {}, { tag: 'wA' }), 'ran');
  assert.deepEqual(starts, ['wA'], 'started again only while the tags differ');
});

test('the wiring: stops before the wallet changes hands, kicks when the wallet opens and the popup closes, hosts that hold one wallet, a popup bound to its wallet', () => {
  const b = read('background.js');
  const doLock = b.slice(b.indexOf('async function doLock()'), b.indexOf('chrome.alarms.onAlarm.addListener((alarm)'));
  assert.ok(doLock.indexOf("bgTrades.stop('lock')") >= 0 && doLock.indexOf("bgTrades.stop('lock')") < doLock.indexOf('await vaultLock()'), 'a lock stops the follow before the wallet locks');
  assert.doesNotMatch(doLock.slice(0, doLock.indexOf("bgTrades.stop('lock')")), /\bawait \w/, 'and before anything awaits');
  const create = b.slice(b.indexOf("'create': async"), b.indexOf("'unlock': async"));
  assert.ok(create.indexOf('await vaultCreate') < create.indexOf("bgTrades.stop('wallet')"), 'a wallet made stops the follow of the one before');
  const remove = b.slice(b.indexOf("'removeWallet': async"), b.indexOf("'setMode': async"));
  assert.ok(remove.indexOf('await vaultUnlock(password)') < remove.indexOf("bgTrades.stop('remove')") && remove.indexOf("bgTrades.stop('remove')") < remove.indexOf('dm.closeWallets()'));
  assert.match(b, /'leaves\.join': async \(cfg\) => \{ bgTrades\.stop\('operator'\);/);
  const after = b.slice(b.indexOf('async function afterUnlock()'), b.indexOf('async function doLock()'));
  assert.ok(after.indexOf('await engine.ensureOpen()') < after.indexOf("bgTrades.kick('unlock')"), 'kicked once the wallet is open');
  assert.match(after, /\.finally\(\(\) => bgTrades\.kick\('unlock'\)\)/, 'and once its leaf wallet runs');
  assert.match(b, /const open = await engine\.ensureOpen\(\)\.catch\(\(\) => false\);[\s\S]{0,300}if \(open\) bgTrades\.kick\('boot'\);/, 'a restart kicks once the wallet is open');
  assert.match(b, /\.finally\(\(\) => \{ if \(open\) bgTrades\.kick\('boot'\); \}\)/);
  assert.match(b, /walletTag: \(\) => openWalletTag\(\),/, 'the wallet followed is the one the engine holds open');
  assert.match(b, /bgTrades\.stop\('locked'\)/);
  assert.match(b, /if \(!uiPorts\) \{ leaves\.tellInUse\(false\)\.catch\(\(\) => \{\}\); bgTrades\.kick\('popup-closed'\); \}/);
  assert.match(b, /chrome\.alarms\.create\(TRADES_ALARM, \{ periodInMinutes: TRADES_ALARM_MINUTES \}\)/);
  assert.match(b, /'trades\.started': async \(\) => \{ bgTrades\.kick\('trade-start'\);/);
  assert.match(b, /msg\.scope === 'utrade-ask'[\s\S]{0,400}startsWith\(chrome\.runtime\.getURL\('offscreen\.html'\)\)/, 'only the offscreen document asks');
  assert.match(b, /leaves\.runUser\(command, args, \{ person: false, tag: o\.tag, guard: o\.guard \}\)/, 'a pass\'s reads are the wallet\'s own work, for its wallet');
  assert.match(b, /'default\.leaf': async \(\{ command, args, person, tag, generation \}\)[\s\S]{0,200}tag: tag \|\| undefined/);
  assert.match(b, /'default\.ark':[^\n]*walletGuard\(generation\)/);
  // The hosts run a trade's command only in the wallet it names.
  assert.match(read('offscreen-leaves.js'), /case 'run': \{\n[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*if \(args\.tag !== undefined && args\.tag !== S\.tag\) throw/);
  assert.match(read('offscreen-ark.js'), /case 'ln': \{\n(?:\s*\/\/[^\n]*\n)*\s*if \(args\.tag !== undefined && args\.tag !== A\.tag\) throw/);
  assert.match(read('offscreen.js'), /^import '\.\/offscreen-trades\.js';$/m);
  // The Web Store package carries every module of the offscreen document.
  const pack = read('README.md').match(/git archive [^`]*/)[0];
  for (const f of ['offscreen.js', 'offscreen-boot.js', 'offscreen-leaves.js', 'offscreen-ark.js', 'offscreen-trades.js']) assert.ok(pack.includes(' ' + f), f + ' is packaged');
  // The popup: its composer's engine bound to the wallet it was opened for, following only under the
  // claim, let go of on a lock, another wallet or the wallet removed.
  const p = read('popup/popup.js');
  assert.match(p, /store: localStorage, tag: \(\) => tag,/);
  assert.doesNotMatch(p, /tag: \(\) => OV && OV\.tag \? OV\.tag : 'default'/);
  assert.match(p, /engine: popupEngine\(userTrade, \{ hold, life,/);
  assert.match(p, /if \(msg\.event === 'locked'\) \{[^\n]*dropComposer\(\)/);
  assert.match(p, /\$\('btnLock'\)\.onclick = async \(\) => \{[^\n]*dropComposer\(\)/);
  assert.match(p, /await rpc\('removeWallet'[\s\S]{0,200}dropComposer\(\);/);
  assert.equal((p.match(/await rpc\('create', [^\n]*\n[^\n]*\n\s*dropComposer\(\);/g) || []).length, 2, 'a wallet made or imported');
  assert.match(p, /composerLife\.generation !== OV\?\.generation/);
  assert.match(p, /msg\.event === 'trades-changed' && OV && msg\.tag && msg\.tag === OV\.tag/);
  assert.match(p, /e\.key === tradesKey\(composerTag\)/);
  assert.match(p, /trpc\('default\.leaf'/);
  assert.match(p, /trpc\('default\.ark'/);
});

import { tradeLife, boundedFetch, overviewMatches } from '../src/trade-lifecycle.js';
import { walletGeneration, invalidateWallet, walletGuard } from '../src/wallet-lifecycle.js';

function isolatedFunction(file, name, end, deps) {
  const source = read(file);
  const body = source.slice(source.indexOf('async function ' + name), source.indexOf(end, source.indexOf('async function ' + name)));
  return Function('deps', 'with (deps) { return (' + body.trim() + '); }')(deps);
}

test('host payment callbacks reject A to B generation changes before polling or retrying', async () => {
  for (const callback of ['run', 'sync', 'coins', 'channelsHeld', 'waiting']) {
    let dispatched = 0;
    const deps = { S: { open: true, tag: 'A' }, walletGeneration: 1, walletStopped,
      WALLET_STOPPED, WALLET_STOPPED_CODE, READS: new Set(), PERSON: 3, SITE: 2,
      noteAsked() {}, personWrite: () => ({}), runCommand: async () => { dispatched++; },
      sync: async () => { dispatched++; }, call: async () => { dispatched++; },
      payThrough: async (_c, _a, callbacks) => {
        deps.walletGeneration++; deps.S.tag = 'B';
        return callbacks[callback]('pay', {});
      },
    };
    const handle = isolatedFunction('offscreen-leaves.js', 'handle', '\nchrome.runtime.onMessage', deps);
    await assert.rejects(handle('run', { tag: 'A', command: 'pay', paying: true }), isWalletStopped);
    assert.equal(dispatched, 0, callback);
  }
});

test('stopped follow cannot start the leaf wallet after its status await', async () => {
  const leaves = await import('../src/leaves.js');
  const waiting = deferred(); let reached = false, starts = 0, live = true;
  await chrome.storage.local.set({ 'ext.walletTag': 'A', 'ext.leaves.byWallet': { A: { server: 'op' } } });
  await chrome.storage.session.set({ 'ext.session.mnemonic': 'test phrase' });
  chrome.runtime.sendMessage = async msg => {
    if (msg.scope === 'oln') return { version: '0.0.0-test' };
    if (msg.op === 'status') { reached = true; await waiting.p; return { ok: true, value: { open: false } }; }
    if (msg.op === 'start') starts++;
    return { ok: true, value: {} };
  };
  const work = leaves.runUser('coins', {}, { tag: 'A', guard: () => live });
  await until(() => reached); live = false; invalidateWallet(); waiting.open();
  await assert.rejects(work, isWalletStopped);
  await assert.rejects(leaves.runUser('coins', {}, { guard: () => false }), isWalletStopped);
  assert.equal(starts, 0);
});

test('host rejects an obsolete start authorization', async () => {
  let opened = 0;
  const deps = { S: { starting: 0 }, walletGeneration: 0, startEpoch: 0, starting: Promise.resolve(), walletStopped,
    chrome: { runtime: { sendMessage: async () => ({ ok: false }) } }, start: () => { opened++; }, replaceGeneration() {} };
  const handle = isolatedFunction('offscreen-leaves.js', 'handle', '\nchrome.runtime.onMessage', deps);
  await assert.rejects(handle('start', { generation: 'obsolete' }), isWalletStopped);
  assert.equal(opened, 0);
  assert.equal(deps.S.starting, 0);
});

test('boardBtcFor retains its scope across every preparation await', async () => {
  for (const blocked of ['walletTag', 'isDefault', 'arkHeld', 'bandOverride']) {
    const wait = deferred(); let reached = false, live = true, dispatched = 0, selected = 0;
    const deps = { walletGeneration: () => 'epoch', walletGuard: (_g, guard) => guard,
      checkWallet: (_g, guard) => { if (!guard()) throw walletStopped(); }, walletStopped,
      walletTag: async () => 'A', isDefault: async () => true, arkHeld: async () => 0n, bandOverride: async () => null,
      engine: { availableFor: () => 1n, btcWindow: () => { selected++; return {}; } },
      A: { priceFor: () => 1 }, boardCap: () => 1n, big: BigInt, boardAskedAt: 0,
      arkHost: async () => { dispatched++; },
    };
    const original = deps[blocked];
    deps[blocked] = async () => { reached = true; await wait.p; return original(); };
    const board = isolatedFunction('src/default-mode.js', 'boardBtcFor', '// Once the ark holds', deps);
    const work = board('1', { tag: 'A', guard: () => live });
    await until(() => reached); live = false; wait.open();
    await assert.rejects(work, isWalletStopped);
    assert.equal(dispatched, 0); assert.equal(selected, 0);
  }
});

test('popup disposal aborts a maker POST and holds the follow lock until work unwinds', async () => {
  const locks = fakeLocks(), life = tradeLife(), hold = holdFollow(locks, 'A');
  await until(() => hold.held);
  let signal;
  const fetcher = boundedFetch(async (_u, init) => { signal = init.signal; return new Promise(() => {}); }, () => life.controller.signal);
  const work = life.run(() => fetcher('https://maker.example/accept', { method: 'POST' }));
  const rejected = assert.rejects(work, isWalletStopped);
  await until(() => signal);
  const stopping = life.stop().finally(() => hold.release());
  assert.equal(signal.aborted, true);
  assert.equal(locks.isHeld(followLock('A')), true);
  await stopping; await rejected; await tick();
  assert.equal(locks.isHeld(followLock('A')), false);
  assert.throws(() => life.run(() => assert.fail('late maker request')), isWalletStopped);
});

test('same wallet lock and unlock invalidates its old RPC guard', () => {
  const captured = walletGeneration(), guard = walletGuard(captured);
  assert.equal(guard(), true);
  invalidateWallet(); invalidateWallet();
  assert.equal(guard(), false);
  assert.notEqual(walletGeneration(), captured);
});

test('stalled POST, fills and output reads abort and release the Web Lock on stop', async () => {
  for (const request of ['post', 'fills', 'output']) {
    const locks = fakeLocks(); let signal;
    const follower = makeFollower({ locks, ask: async () => ({}),
      depsOf: (wallet, ask) => backgroundDeps(wallet, { ask, store: memStore(), fetchFn: async (_url, init) => { signal = init.signal; return new Promise(() => {}); } }),
      createEngine: deps => ({ records: () => [makerTrade('t', 's')], advance: () => request === 'post'
        ? deps.fetchJson(MAKER, { method: 'POST' }) : request === 'fills' ? deps.relayFills(AA, BB) : deps.outputValue('tx', 0) }),
    });
    const work = follower.pass({ tag: 'A', token: 'epoch' });
    await until(() => signal);
    follower.stop();
    assert.equal(signal.aborted, true);
    assert.equal((await work).why, 'stopped');
    assert.equal(locks.isHeld(followLock('A')), false);
  }
});

test('network deadline includes a stalled response body', async () => {
  const fetcher = boundedFetch(async () => ({ json: () => new Promise(() => {}) }), () => new AbortController().signal, 10);
  const keepAlive = setTimeout(() => {}, 100);
  try { await assert.rejects((await fetcher(MAKER)).json(), { name: 'TimeoutError' }); } finally { clearTimeout(keepAlive); }
});

test('trade alarm is cleared on lock and when no open trades remain', async () => {
  const calls = []; let open = 1;
  const conductor = makeConductor({ unlocked: async () => true, walletTag: async () => 'A', operator: async () => ({ server: 'op' }),
    token: () => 'epoch', pass: async () => ({ open }), alarm: on => calls.push(on), tellStop() {}, setTimeout: () => 1, clearTimeout() {} });
  await conductor.kick('boot'); assert.equal(calls.at(-1), true);
  open = 0; await conductor.kick('trade-start'); assert.equal(calls.at(-1), false);
  open = 1; await conductor.kick('trade-start');
  await conductor.stop('lock'); assert.equal(calls.at(-1), false);
  await conductor.kick('alarm'); assert.equal(calls.at(-1), false);
});

test('delayed overview never overwrites the currently displayed wallet or unlock generation', async () => {
  const A = { tag: 'A', generation: 'one' }, B = { tag: 'B', generation: 'two' };
  let OV = A, epoch = 1;
  const captured = OV, capturedEpoch = epoch, waiting = deferred();
  const work = waiting.p.then(value => { if (overviewMatches(OV, captured, value, epoch, capturedEpoch)) OV = value; });
  OV = B; epoch++; waiting.open(A); await work;
  assert.equal(OV, B);
  assert.equal(overviewMatches({ ...A, generation: 'new' }, A, A, 1, 1), false);
  assert.equal(overviewMatches(A, A, A, 1, 1), true);
});

test('Ark boarding checks the captured instance before selection, signing and broadcast callbacks', async () => {
  for (const stage of ['selection', 'signing', 'broadcast']) {
    const gate = deferred(); let reached = false, signed = 0, broadcast = 0;
    const deps = { A: { tag: 'A' }, arkGeneration: 1, WALLET_STOPPED, WALLET_STOPPED_CODE,
      utxos: async () => { if (stage === 'selection') { reached = true; await gate.p; } return []; },
      drain: (_sel, _change, check) => async () => ({ finish: () => { check(); signed++; } }),
      broadcast: async () => { broadcast++; },
    };
    deps.A.ark = { isOpen: () => true, board: async chain => {
      if (stage === 'selection') assert.fail('dispatched after selection changed wallets');
      const built = await chain.buildUnsigned(); reached = true; await gate.p;
      if (stage === 'signing') built.finish(); else await chain.broadcast('hex');
    } };
    const board = isolatedFunction('offscreen-ark.js', 'board', '\nfunction need()', deps);
    const work = board({ tag: 'A' });
    await until(() => reached); deps.arkGeneration++; deps.A.tag = 'B'; deps.A.ark = {}; gate.open();
    await assert.rejects(work, e => e.code === WALLET_STOPPED_CODE);
    assert.equal(signed, 0); assert.equal(broadcast, 0);
  }
});

test('replacement aborts a stalled pass left by the previous worker', async () => {
  const locks = fakeLocks(); let signal;
  const follower = makeFollower({ locks, ask: async () => ({}),
    depsOf: (wallet, ask) => backgroundDeps(wallet, { ask, store: memStore(), fetchFn: async (_url, init) => { signal = init.signal; return new Promise(() => {}); } }),
    createEngine: deps => ({ records: () => [makerTrade('t', 's')], advance: () => deps.outputValue('tx', 0) }),
  });
  const old = follower.pass({ tag: 'A', token: 'old' });
  await until(() => signal);
  const replacement = follower.pass({ tag: 'A', token: 'new' });
  assert.equal(signal.aborted, true);
  assert.equal((await old).why, 'stopped');
  assert.equal((await replacement).why, 'held');
  assert.equal(locks.isHeld(followLock('A')), false);
  follower.stop();
});

import { payThrough as realPayThrough } from '../src/leaf-schedule.js';

test('real host payment exits at the first poll after a wallet switch and clears holds', async () => {
  for (const kind of ['planned', 'in_channel']) {
    let sleeps = 0, syncs = 0;
    const deps = { S: { open: true, tag: 'A' }, walletGeneration: 1, walletStopped,
      WALLET_STOPPED, WALLET_STOPPED_CODE, READS: new Set(), PERSON: 3, SITE: 2,
      RELEASE_WAIT_MS: 10800000, settleMinutesOf: () => 1, emit() {},
      noteAsked() {}, personWrite: () => ({}),
      runCommand: async c => { if (c === 'pay') throw { kind, release: ['coin'], close: ['coin'] }; return {}; },
      sync: async () => { syncs++; }, call: async () => ({ result: [{ leaf_id: 'coin', state: 'given' }] }),
      payThrough: (c, a, io) => realPayThrough(c, a, { ...io, sleep: async () => {
        sleeps++;
        assert.ok(deps.S.releasing);
        if (kind === 'in_channel') assert.ok(deps.S.channelsHeldUntil);
        deps.restartWorker(walletStopped());
      } }),
      startEpoch: 0, starting: null, ticking: false, worker: null, pending: new Map(), Q: { failAll() {} },
      workerRefusal: walletStopped, clearTimeout() {}, retireBringer() {}, wakeSleepers() {},
    };
    const source = read('offscreen-leaves.js');
    for (const name of ['replaceGeneration', 'restartWorker']) {
      const start = source.indexOf(`function ${name}(`);
      const end = source.indexOf('\n}', start) + 2;
      deps[name] = Function('deps', 'with (deps) { return (' + source.slice(start, end) + '); }')(deps);
    }
    const handle = isolatedFunction('offscreen-leaves.js', 'handle', '\nchrome.runtime.onMessage', deps);
    await assert.rejects(handle('run', { tag: 'A', command: 'pay', paying: true }), isWalletStopped);
    assert.equal(sleeps, 1);
    assert.equal(syncs, 1);
    assert.equal(deps.S.releasing, null);
    assert.equal(deps.S.channelsHeldUntil, null);
  }
});

test('popup recovery refreshes the same unlocked wallet and rebuilds its composer', async () => {
  for (const changedTag of [false, true]) {
    const calls = [];
    const deps = { OV: { tag: 'A', generation: 'old' }, overviewEpoch: 0,
      chrome: { runtime: {} },
      dropComposer() { calls.push('drop'); deps.overviewEpoch++; },
      uiRequest: async (_runtime, method) => {
        calls.push(method);
        if (method === 'state') return { unlocked: true };
        return { tag: changedTag ? 'B' : 'A', generation: 'new' };
      },
      renderOverview() { calls.push('render'); }, reopenTrade() { calls.push('rebuild'); },
    };
    const recover = isolatedFunction('popup/popup.js', 'recoverWallet', '// ---- balance ----', deps);
    await recover();
    assert.equal(deps.OV.generation, changedTag ? 'old' : 'new');
    assert.deepEqual(calls, changedTag ? ['drop', 'state', 'overview'] : ['drop', 'state', 'overview', 'render', 'rebuild']);
  }
  const popup = read('popup/popup.js');
  assert.match(popup, /if \(isWalletStopped\(e\)\) recoverWallet\(\)/);
  assert.match(popup, /if \(msg\?\.scope === 'wallet-lifecycle'\) recoverWallet\(\)/);
});

test('trade fetchJson wrappers preserve HTTP status and JSON body for terminal accept refusals', async () => {
  const body = { error: 'coin deadbeef01 is live now, not held for the swap', code: 'not_held', swap: 's1', coin: 'deadbeef01' };
  const { deps } = backgroundDeps(
    { tag: 'A', server: 'https://op.example' },
    { ask: async () => ({}), store: memStore(), fetchFn: async () => ({ ok: false, status: 409, json: async () => body }) },
  );
  let err = null;
  try { await deps.fetchJson(MAKER + '/v1/accept', { method: 'POST', body: JSON.stringify({ swap: 's1', accept: {} }) }); } catch (e) { err = e; }
  assert.ok(err, 'HTTP 409 throws');
  assert.equal(err.status, 409);
  assert.deepEqual(err.body, body);
  const gone = acceptRefusalGone(err, 's1');
  assert.ok(gone && gone.gone === true && gone.code === 'not_held' && gone.coin === 'deadbeef01');

  // Verify popup/popup.js and src/site-trade.js fetchJson wrappers attach e.status and e.body too.
  for (const file of ['popup/popup.js', 'src/site-trade.js']) {
    const src = read(file);
    assert.match(src, /if \(!r\.ok\) \{ const e = new Error\(j\?\.error \|\| \('HTTP ' \+ r\.status\)\); e\.status = r\.status; e\.body = j; throw e; \}/, `${file} preserves status and body`);
  }
});

test('background trade follower classifies 409 margin refusals as terminal gone and fails closed on gone: false / sending / swap mismatch', async () => {
  const fetchErr = async (body, status = 409) => {
    const { deps } = backgroundDeps(
      { tag: 'A', server: 'https://op.example' },
      { ask: async () => ({}), store: memStore(), fetchFn: async () => ({ ok: false, status, json: async () => body }) },
    );
    try { await deps.fetchJson(MAKER + '/v1/accept', { method: 'POST', body: JSON.stringify({ swap: 's1', accept: {} }) }); } catch (e) { return e; }
    throw new Error('expected HTTP error');
  };

  // Structured margin refusal code (error text intentionally does not match TERMINAL_MARGIN_RE).
  const marginCode = acceptRefusalGone(await fetchErr({ error: 'offer rejected due to fee floor', code: 'margin', kind: 'refused', status: 422, swap: 's1' }), 's1');
  assert.ok(marginCode && marginCode.gone === true && marginCode.code === 'margin' && marginCode.swap === 's1');

  // Unstructured local top-up margin refusal message on HTTP 409.
  const topUpMsg = `the acceptance takes 10 of asset ${AA} out of what the offer gives into the margin, and pays from one coin, which the offer's margin covers`;
  const marginMsg = acceptRefusalGone(await fetchErr({ error: topUpMsg, kind: 'refused' }), 's1');
  assert.ok(marginMsg && marginMsg.gone === true && marginMsg.code === 'margin');

  // Uncertainty precedence and fail-closed guards.
  assert.equal(acceptRefusalGone(await fetchErr({ error: '422 margin', code: 'margin', gone: false, swap: 's1' }), 's1'), null);
  assert.equal(acceptRefusalGone(await fetchErr({ error: 'coin deadbeef01 is sending now, not held for the swap', gone: true, code: 'not_held', swap: 's1' }), 's1'), null);
  assert.equal(acceptRefusalGone(await fetchErr({ error: '422 margin', code: 'margin', gone: true, swap: 'other' }), 's1'), null);

  // End-to-end through the background follower: a 409 margin refusal cancels immediately and leaves sent
  // (repricing immediately with no alternate maker returns the trade), while an explicit gone: false 409
  // keeps the trade in sent without calling swap_cancel.
  const W = world();
  const baseFetch = W.fetch;
  const seenAccepts = [];
  W.libs.wA.swaps.set('s1', { swap: 's1', state: 'accepted' });
  W.libs.wA.swaps.set('s2', { swap: 's2', state: 'accepted' });
  W.fetch = async (url, init, by) => {
    if (url === MAKER + '/v1/accept') {
      const b = JSON.parse(init.body);
      seenAccepts.push(b.swap);
      if (b.swap === 's1') return { ok: false, status: 409, json: async () => ({ error: 'offer rejected due to fee floor', code: 'margin', swap: 's1' }) };
      if (b.swap === 's2') return { ok: false, status: 409, json: async () => ({ error: '422 margin', code: 'margin', gone: false, swap: 's2' }) };
    }
    if (url.endsWith('/v1/quotes')) return { ok: true, status: 200, json: async () => ({ quotes: [] }) };
    return baseFetch(url, init, by);
  };
  const nowMs = Date.now();
  W.put('wA', [makerTrade('t1', 's1', { sentAt: nowMs - 1000 }), makerTrade('t2', 's2', { sentAt: nowMs - 1000 })]);
  await W.sw.kick('boot');
  assert.deepEqual(seenAccepts, ['s1', 's2'], 'both accept fixtures received their 409 refusal responses');
  const t1 = W.rec('t1');
  const t2 = W.rec('t2');
  assert.equal(t1.state, 'returned', '409 margin refusal immediately cancels and exits sent via advanceGone');
  assert.equal(t1.gave?.[0]?.swap, 's1');
  assert.equal(t1.gave?.[0]?.why, 'offer rejected due to fee floor');
  assert.equal(W.libs.wA.swaps.get('s1').state, 'cancelled');
  assert.equal(t2.state, 'sent', 'explicit gone: false stays in sent without cancelling');
  assert.equal(t2.gave, undefined);
  assert.equal(W.libs.wA.swaps.get('s2').state, 'accepted');
  await W.sw.stop();
});
