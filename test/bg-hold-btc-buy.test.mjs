// Hold-invoice BTC purchase flow in the extension: non-blocking pay (wait: false) across the
// popup, background follower, service worker, offscreen-ark, and site-trade boundaries, background
// follow to claim/settle (htlc-2 and htlc-1 fallback), desk-cancel recovery, store-reset safety,
// wallet-lock safety, and v1 wait-first fallback.
//   node --test test/bg-hold-btc-buy.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/chrome-stub.mjs';
import { createEngine } from '../vendor/user-trade.js';
import { mountBtcArk, arkConfig } from '../vendor/btc-ark.js';
import { decodeBolt11 } from '../vendor/bolt11.js';
import { makeFollower, backgroundDeps, holdFollow, popupEngine, askThrough, tradesKey } from '../src/trade-follow.js';
import { makeConductor, answerWire, PASS_FAST_MS } from '../src/bg-trades.js';
import { isWalletStopped, walletStopped, WALLET_STOPPED, WALLET_STOPPED_CODE } from '../src/wallet-stopped.js';
import { invalidateWallet } from '../src/wallet-lifecycle.js';
import { toWire, fromWire } from '../src/wire.js';
import { isReadOnly, commandDeadline } from '../src/leaf-deadline.js';
import { createQueue, UPKEEP, PERSON } from '../src/leaf-queue.js';
import { fakeLocks } from './helpers/fake-locks.mjs';

const X = 'aa'.repeat(32);
const MAKER = 'https://maker.example';
const LNTB = 'lntb200u1p4wy0ptsp58klvvgcchzulj3kzftnj037meh8577j75uy903fsyfsupg2ld0sspp5u7vlrjpcpe8z952smk9zn6wefcsz55em92upm0lwsuf26e4hp3gsdq5v3snxgrrdpjkx6eqd9hqxqy9gcqcqz9c9qyysgqhy747ysgx623vxwyt83t875mje9s6kqn4j6flq8f24emqkwy7afhqpw92v23vewqxk8mxulxwg2cr86qyact8tks56v76tlzy45ps3gp87tptd';
const H = 'e799f1c8380e4e22d150dd8a29e9d94e202a533b2ab81dbfee8712ad66b70c51';
const P = 'ef'.repeat(32);
const SEND_DELTA = 258;
const wire = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const tick = () => new Promise((r) => setImmediate(r));
const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
function deferred() { let open, fail; const p = new Promise((r, j) => { open = r; fail = j; }); return { p, open, fail }; }
async function until(f, what = 'condition') {
  for (let i = 0; i < 500; i++) { if (f()) return; await new Promise((r) => setTimeout(r, 2)); }
  throw new Error('timed out waiting for ' + what);
}

function memStore() {
  const m = new Map();
  const writes = [];
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { const s = String(v); writes.push({ k, v: s }); m.set(k, s); },
    removeItem: (k) => { writes.push({ k, v: null }); m.delete(k); },
    m,
    writes,
  };
}

function isolatedFunction(file, name, end, deps) {
  const source = read(file);
  const start = source.indexOf('async function ' + name);
  const body = source.slice(start, source.indexOf(end, start));
  return Function('deps', 'with (deps) { return (' + body.trim() + '); }')(deps);
}

function barkWorker(bark) {
  const w = {
    onmessage: null,
    postMessage({ id, op, args }) {
      let value, error;
      try {
        if (op !== 'open') {
          const c = args.command;
          if (c === 'info') {
            value = {
              network: 'testnet4', min_board_sat: '10000', max_vtxo_sat: '5000000',
              vtxo_exit_delta: 72, max_route_delay: 218, htlc_send_expiry_delta: SEND_DELTA,
            };
          } else if (c === 'balance') {
            value = { spendable: '500000', total: '500000' };
          } else if (c === 'pay_fee') {
            value = { fee: '125', max_route_delay: 218, htlc_send_expiry_delta: SEND_DELTA };
          } else if (c === 'pay') {
            bark.payArgs.push(args.args);
            bark.holds = bark.next === 'held';
            if (bark.next === 'complete') bark.paid = true;
            value = bark.next === 'failed-back' ? { state: 'none' }
              : bark.next === 'refused' ? { state: 'failed', reason: 'no route' }
                : bark.next === 'held' ? { state: 'pending' }
                  : { state: 'complete', preimage: bark.preimage || P };
          } else if (c === 'pay_status') {
            bark.statusCalls.push(args.args);
            value = bark.holds ? { state: 'pending' }
              : bark.paid ? { state: 'complete', preimage: bark.preimage || P }
                : { state: 'none' };
          } else {
            value = {};
          }
        } else {
          value = true;
        }
      } catch (e) {
        error = { message: e.message };
      }
      setTimeout(() => w.onmessage({ data: error ? { id, ok: false, error } : { id, ok: true, value } }), 0);
    },
    terminate() {},
  };
  return w;
}

function leafLibrary(nowSec) {
  const L = {
    locks: [],
    places: { instant_limit: null },
    info: {
      tip: { median_time: nowSec },
      exit_delay_units: 2,
      server_info: {
        templates: { list: ['htlc-1', 'htlc-2'] },
        locks: { unroll_seconds: 3600, max_seconds: 14 * 86400 },
        fills: { round_interval_seconds: 60, block_seconds: 60 },
      },
    },
    coins: [{ leaf_id: 'c1', asset: X, value: '1000000', state: 'live', expiry: nowSec + 86400 * 30 }],
    receives: {},
    parts: [],
    asked: [],
    posted: null,
    lockPosted: null,
  };
  L.answer = async (cmd, a = {}) => {
    L.asked.push(cmd);
    switch (cmd) {
      case 'coins': return L.coins.map((c) => ({ ...c }));
      case 'plans': return { plans: [] };
      case 'sync': return { ok: true };
      case 'participations': return L.parts.map((p) => ({ ...p }));
      case 'info': return L.info;
      case 'coin_places': return L.places;
      case 'lightning_receive_quote':
        return {
          asset: X, amount: a.amount, fee: '200',
          value: String(BigInt(a.amount) - 200n), claim_margins: '416',
          claimed: String(BigInt(a.amount) - 616n),
        };
      case 'settle_quote':
        return { asset: X, value: a.value, fee: '3', after: String(BigInt(a.value) - 3n) };
      case 'lightning_receive':
        L.receives[a.hash] = { state: 'waiting' };
        return { invoice: 'lnsqrt-x', fee: '200', value: String(BigInt(a.amount) - 200n) };
      case 'lightning_receives':
        return JSON.parse(JSON.stringify(L.receives));
      case 'lightning_receive_ready':
        return L.ready ? { ready: true } : { ready: false, why: 'waiting for round' };
      case 'lightning_post_preimage':
        L.posted = { ...a };
        return { ok: true };
      case 'lightning_receive_preimage':
        L.receives[a.hash].preimage = a.preimage;
        L.receives[a.hash].state = 'received';
        L.receives[a.hash].leaf = 'r1';
        L.coins.push({ leaf_id: 'r1', asset: X, value: '39384', state: 'live' });
        return { ok: true };
      case 'lock_request':
        L.locks.push({ role: 'payee', hash: a.hash, state: 'asked', asset: a.asset, value: a.amount });
        return { kind: 'arca-lock-request', payment_hash: a.hash, asset: a.asset, value: a.amount, min_timeout: a.min_timeout, owner: 'k' };
      case 'lock_ready': {
        const l = L.locks.find((x) => x.hash === a.hash);
        return l && l.state === 'held' ? { ready: true, home_in: 99999 } : { ready: false, why: 'the lock has not come' };
      }
      case 'lock_paid':
        return { payment_hash: a.hash, paid: true };
      case 'lock_unpaid':
        return { payment_hash: a.hash, paid: false };
      case 'lock_preimage': {
        const l = L.locks.find((x) => x.hash === a.hash);
        l.preimage = a.preimage;
        L.lockPosted = a.preimage;
        l.state = 'claimed';
        l.claimed_into = ['lk1'];
        L.coins.push({ leaf_id: 'lk1', asset: X, value: '39384', state: 'live' });
        return { payment_hash: a.hash, state: 'claimed' };
      }
      case 'locks':
        return JSON.parse(JSON.stringify(L.locks));
      case 'quote':
        return { coins: (a.leaves || []).map((l) => ({ leaf_id: l, fee: '3' })) };
      case 'participate':
        L.parts = (a.leaves || []).map((l, i) => ({ participation: 'p' + i, state: 'pending' }));
        return { participations: L.parts };
      default:
        throw Object.assign(new Error('refused: no such command ' + cmd), { kind: 'refused' });
    }
  };
  return L;
}

// Builds a full extension trade world: popup engine + real offscreen-ark `handle('ln')` over
// real `mountBtcArk` + real `makeConductor` + real `makeFollower` + JSON wire serialization on
// every message boundary.
async function holdWorld(t, { hold = true, invoiceTtlS = 300, barkNext = 'held', deskLockResponse = null, deskPaidState = () => 'awaiting_hold', onPaidFetch = null } = {}) {
  const nowMs = 1_700_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const bark = { next: barkNext, holds: false, paid: false, payArgs: [], statusCalls: [] };
  const ark = mountBtcArk({
    makeWorker: () => barkWorker(bark),
    mnemonic: () => 'test mnemonic',
    config: arkConfig({ server: 'https://ark.example', esplora: 'https://esplora.example', network: 'testnet4' }),
    decode: (inv) => {
      const d = decodeBolt11(inv);
      return { ...d, timestamp: nowSec, expiry: invoiceTtlS };
    },
  });
  t.after(() => ark.close());
  await ark.open();

  const offscreenArkHandle = isolatedFunction('offscreen-ark.js', 'handle', '\nchrome.runtime.onMessage', {
    A: { ark, tag: 'wA' },
    need: () => { if (!ark.isOpen()) throw { message: 'the Bitcoin ark wallet is not open' }; return ark; },
    toWire, fromWire,
    WALLET_STOPPED, WALLET_STOPPED_CODE,
  });

  const L = leafLibrary(nowSec);
  const store = memStore();
  const locks = fakeLocks();
  const posts = [];
  const changed = [];
  const timers = [];
  let unlocked = true;
  let popupOpen = true;

  const admitted = async () => ({
    pairs: { chains: { g: { pairs: [{ pay: 'BTC', receive: X, sources: ['btc-gateway'] }] } } },
    genesis: 'g',
  });

  const fetchImpl = async (url, init, by) => {
    const body = init && init.body ? JSON.parse(init.body) : null;
    if (url.endsWith('/v1/quotes')) {
      return { ok: true, status: 200, json: async () => ({ quotes: [{ give_asset: X, want_asset: 'BTC', rate_num: '1', rate_den: '2', min_give: '1000', max_give: '1000000' }] }) };
    }
    if (url.includes('/v1/btc/')) posts.push({ path: url.split('/v1/btc/')[1], body, by });
    if (url.endsWith('/v1/btc/firm')) {
      return {
        ok: true, status: 200,
        json: async () => ({
          swap: 'sw-hold-1', invoice: LNTB, give: body.give, want: '20000',
          expires_at: nowSec + invoiceTtlS, lock: ['htlc-2'],
          ...(hold ? { hold: true } : {}),
        }),
      };
    }
    if (url.endsWith('/v1/btc/lock')) {
      if (deskLockResponse) return deskLockResponse(body);
      return { ok: true, status: 200, json: async () => ({ swap: body.swap, state: hold ? 'awaiting_hold' : 'locked', leg: null }) };
    }
    if (url.endsWith('/v1/btc/paid')) {
      if (onPaidFetch && by === 'background') return onPaidFetch(body, init);
      return { ok: true, status: 200, json: async () => ({ swap: body.swap, state: deskPaidState() }) };
    }
    if (url.endsWith('/v1/btc/release')) {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  // Every ark call crosses JSON wire + real offscreen-ark `case 'ln'` + real `mountBtcArk`.
  const callArkLn = async (method, wireArgs, { tag, guard } = {}) => {
    if (!unlocked || tag !== 'wA') throw walletStopped();
    if (guard && !guard()) throw walletStopped();
    const res = await offscreenArkHandle('ln', wire({ method, args: wireArgs, tag }));
    return wire(res);
  };

  let follower;
  const makeSw = () => makeConductor({
    unlocked: async () => unlocked,
    walletTag: async () => 'wA',
    operator: async () => ({ server: 'https://op.example' }),
    pass: async (wallet) => wire(await follower.pass(wire(wallet))),
    tellStop: async () => { follower.stop(); },
    leaf: async (command, args, { tag, guard }) => {
      if (!unlocked || tag !== 'wA') throw walletStopped();
      if (guard && !guard()) throw walletStopped();
      return wire(await L.answer(command, wire(args)));
    },
    ark: (method, args, o) => callArkLn(method, args, o),
    context: async () => ({ ark: true, held: {}, vesting: [], prices: {} }),
    btcAtAddress: async () => '0',
    btcMove: () => {},
    prepare: () => {},
    changed: (tag, what) => { changed.push({ tag, ...what }); },
    popupOpen: () => popupOpen,
    token: (() => { let n = 0; return () => 'tok-' + (++n); })(),
    setTimeout: (f, ms) => { const item = { f, ms }; timers.push(item); return item; },
    clearTimeout: (item) => { const i = timers.indexOf(item); if (i >= 0) timers.splice(i, 1); },
  });
  let sw = makeSw();

  const ask = askThrough(async (msg) => wire(await answerWire(sw, wire(msg))));
  follower = makeFollower({
    createEngine, ask, locks, now: () => nowMs,
    depsOf: (wallet, askFor) => {
      const made = backgroundDeps(wallet, {
        ask: askFor, store, locks, now: () => nowMs,
        fetchFn: (u, i) => fetchImpl(u, i, 'background'),
      });
      made.deps.makers = () => [MAKER];
      made.deps.admitted = admitted;
      return made;
    },
  });

  // Popup side: same arkBtc proxy pattern as popup/popup.js:2529 over JSON wire -> offscreen-ark.
  const popupArk = new Proxy({}, {
    get: (_, method) => async (arg) => fromWire(await callArkLn(String(method), toWire(arg), { tag: 'wA' })),
  });
  const popupHold = holdFollow(locks, 'wA');
  await tick();
  const popupRaw = createEngine({
    leaves: { command: (cmd, args) => L.answer(cmd, args) },
    fetchJson: async (url, init) => {
      const r = await fetchImpl(url, init, 'popup');
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      return j;
    },
    makers: () => [MAKER],
    relayBook: async () => [],
    admitted,
    btc: popupArk,
    onchain: null,
    store,
    tag: () => 'wA',
    locks,
    now: () => nowMs,
  });
  const popup = popupEngine(popupRaw, {
    hold: popupHold,
    life: { alive: true },
    started: () => { sw.kick('trade-start'); },
  });

  const closePopup = async () => {
    while (sw.state().running) await tick();
    popupHold.release();
    popupOpen = false;
    await tick();
  };
  const drain = async () => {
    for (let i = 0; i < 10; i++) await tick();
  };
  const restartSw = () => { sw = makeSw(); return sw; };
  const records = () => JSON.parse(store.getItem(tradesKey('wA')) || '[]');
  const setUnlocked = (v) => { unlocked = v; };
  return { bark, L, store, posts, changed, timers, get sw() { return sw; }, restartSw, follower, popup, closePopup, drain, records, setUnlocked };
}

test('offscreen-ark ln boundary preserves wait: false and BigInt args across JSON wire (and defaults wait: true)', async (t) => {
  const bark = { next: 'held', holds: false, paid: false, payArgs: [], statusCalls: [] };
  const ark = mountBtcArk({
    makeWorker: () => barkWorker(bark),
    mnemonic: () => 'test mnemonic',
    config: arkConfig({ server: 'https://ark.example', esplora: 'https://esplora.example', network: 'testnet4' }),
    decode: decodeBolt11,
  });
  t.after(() => ark.close());
  await ark.open();

  const handle = isolatedFunction('offscreen-ark.js', 'handle', '\nchrome.runtime.onMessage', {
    A: { ark, tag: 'wA' },
    need: () => ark,
    toWire, fromWire,
    WALLET_STOPPED, WALLET_STOPPED_CODE,
  });

  // Exercise the exact dm.arkLightning + toWire/fromWire + JSON message round-trip.
  const dm = await import('../src/default-mode.js');
  await chrome.storage.local.set({ 'ext.walletTag': 'wA' });
  await chrome.storage.session.set({ 'ext.session.mnemonic': 'test mnemonic' });
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    const delivered = wire(msg);
    if (delivered.scope === 'oln' && delivered.op === 'hello') return { version: '0.0.0-test' };
    if (delivered.scope === 'ark') return { ok: true, value: wire(await handle(delivered.op, delivered.args)) };
    return undefined;
  };

  // Non-blocking pay (wait: false) with BigInt maxFeeSats.
  const rHold = fromWire(await dm.arkLightning('pay', toWire({ invoice: LNTB, maxFeeSats: 125n, maxDelay: 366, wait: false }), { tag: 'wA' }));
  assert.equal(rHold.state, 'pending');
  assert.equal(bark.payArgs[0].wait, false, 'wait: false reaches Bark worker intact');
  assert.equal(bark.payArgs[0].max_fee_sats, '125');

  // Default pay (wait omitted -> true).
  const rV1 = fromWire(await dm.arkLightning('pay', toWire({ invoice: LNTB, maxFeeSats: 125n, maxDelay: 366 }), { tag: 'wA' }));
  assert.equal(rV1.state, 'pending');
  assert.equal(bark.payArgs[1].wait, true, 'wait defaults to true when omitted');

  // payStatus polling across the wire.
  assert.deepEqual(fromWire(await dm.arkLightning('payStatus', toWire(H), { tag: 'wA' })), { state: 'pending' });
  bark.holds = false; bark.paid = true;
  assert.deepEqual(fromWire(await dm.arkLightning('payStatus', toWire(H), { tag: 'wA' })), { state: 'complete', preimage: P });

  // Exercise the actual site-trade.js arkBtcFor proxy over JSON wire -> offscreen-ark -> mountBtcArk.
  const { arkBtcFor } = await import('../src/site-trade.js');
  const siteBtc = arkBtcFor('wA');
  assert.equal(await siteBtc.balance(), 500000n, 'site-trade balance decodes BigInt from wire');
  const rt = await siteBtc.payRoute(LNTB);
  assert.equal(rt.fee, 125n, 'site-trade payRoute decodes BigInt fee from wire');
  const sitePay = await siteBtc.pay({ invoice: LNTB, maxFeeSats: 125n, maxDelay: 366, wait: false });
  assert.equal(sitePay.state, 'pending');
  assert.equal(bark.payArgs[2].wait, false, 'site-trade pay preserves wait: false and BigInt maxFeeSats');
  assert.equal(bark.payArgs[2].max_fee_sats, '125');
  await assert.rejects(arkBtcFor('wB').pay({ invoice: LNTB, maxFeeSats: 125n, maxDelay: 366, wait: false }), isWalletStopped);

  // Wallet invalidation during ensureOffscreen() (same tag reopened) must block stale dispatch.
  let arkDispatches = 0;
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    const delivered = wire(msg);
    if (delivered.scope === 'oln' && delivered.op === 'hello') {
      invalidateWallet();
      return { version: '0.0.0-test' };
    }
    if (delivered.scope === 'ark') { arkDispatches++; return { ok: true, value: {} }; }
    return undefined;
  };
  await assert.rejects(siteBtc.pay({ invoice: LNTB, maxFeeSats: 125n, maxDelay: 366, wait: false }), isWalletStopped);
  assert.equal(arkDispatches, 0, 'invalidated wallet generation never dispatches ark pay');
});

test('hold-mode BTC buy: popup confirms with wait: false, closes, background follows payStatus to htlc-2 claim and settle', async (t) => {
  const W = await holdWorld(t, { hold: true, invoiceTtlS: 300, barkNext: 'held' });
  await W.sw.kick('unlock');

  const q = await W.popup.quote({ payAsset: 'BTC', receiveAsset: X, amount: '20125' });
  assert.ok(q.ok, q.why);
  assert.equal(W.posts.find((p) => p.path === 'firm').body.hold, true, 'popup requests hold: true');

  const rec = await W.popup.confirm(q.choice, q.ticket);
  assert.equal(rec.hold, true);
  assert.equal(rec.state, 'sent');
  assert.equal(rec.payAnswered, true);
  assert.equal(W.bark.payArgs.length, 1);
  assert.equal(W.bark.payArgs[0].wait, false, 'non-blocking pay across extension wire');
  const paths = W.posts.map((p) => p.path);
  assert.ok(paths.indexOf('lock') >= 0 && paths.indexOf('lock') < paths.indexOf('paid'), '/v1/btc/lock precedes /v1/btc/paid');

  // User closes popup; background follower takes over.
  await W.closePopup();
  let r = await W.sw.kick('popup-closed');
  await W.drain();
  assert.equal(r.ran, true);
  assert.equal(r.why, 'done');
  assert.equal(W.records()[0].state, 'sent', 'still pending while HTLC is held');
  assert.equal(W.bark.statusCalls.length, 1, 'polled payStatus over ark wire');
  assert.equal(W.bark.statusCalls[0].hash, H, 'payStatus polled exact swap payment hash');
  assert.equal(W.posts.filter((p) => p.path === 'paid' && p.by === 'background').length, 1, 'background nudged /v1/btc/paid');
  assert.equal(W.timers[0].ms, PASS_FAST_MS, 'scheduled fast follow while pending');

  // Desk locks htlc-2 and settles the hold invoice -> Bark completes with preimage.
  W.L.locks[0].state = 'held';
  W.bark.holds = false;
  W.bark.paid = true;
  r = await W.sw.kick('timer');
  assert.equal(r.why, 'done');
  assert.equal(W.records()[0].preimage, P);
  assert.equal(W.L.lockPosted, P, 'background claimed htlc-2 lock via lock_preimage');
  assert.equal(W.records()[0].receiveState, 'received');
  assert.equal(W.bark.payArgs.length, 1, 'BTC never paid twice');

  // Round releases -> settled and popup notified.
  W.L.parts.forEach((p) => { p.state = 'released'; p.new_leaves = [{ state: 'live' }]; });
  r = await W.sw.kick('timer');
  assert.equal(r.why, 'done');
  assert.equal(W.records()[0].state, 'settled');
  assert.ok(W.changed.some((c) => c.tag === 'wA' && c.state === 'settled'));
});

test('hold-mode BTC buy in background: desk htlc-1 fallback claims receive and settles', async (t) => {
  const W = await holdWorld(t, { hold: true, invoiceTtlS: 300, barkNext: 'held' });
  await W.sw.kick('unlock');
  const q = await W.popup.quote({ payAsset: 'BTC', receiveAsset: X, amount: '20125' });
  assert.ok(q.ok, q.why);
  await W.popup.confirm(q.choice, q.ticket);
  assert.equal(W.records()[0].leg, 'htlc-2');
  await W.closePopup();

  // Desk falls back to htlc-1 receive and settles hold.
  W.L.receives[H].state = 'issuing';
  W.bark.holds = false;
  W.bark.paid = true;
  await W.sw.kick('popup-closed');
  assert.equal(W.records()[0].leg, 'htlc-1');
  assert.deepEqual(W.L.posted, { hash: H, preimage: P });
  assert.equal(W.records()[0].receiveState, 'received');

  W.L.parts.forEach((p) => { p.state = 'released'; p.new_leaves = [{ state: 'live' }]; });
  await W.sw.kick('timer');
  assert.equal(W.records()[0].state, 'settled');
});

test('hold-mode BTC buy: desk-cancel recovery returns trade cleanly in background', async (t) => {
  let deskState = 'awaiting_hold';
  const W = await holdWorld(t, { hold: true, invoiceTtlS: 300, barkNext: 'held', deskPaidState: () => deskState });
  await W.sw.kick('unlock');
  const q = await W.popup.quote({ payAsset: 'BTC', receiveAsset: X, amount: '20125' });
  assert.ok(q.ok, q.why);
  await W.popup.confirm(q.choice, q.ticket);
  await W.closePopup();

  // Desk cancels hold -> Bark fails back HTLC -> payStatus reports 'none' and desk says 'cancelled'.
  W.bark.holds = false;
  W.bark.paid = false;
  deskState = 'cancelled';
  const r = await W.sw.kick('popup-closed');
  await W.drain();
  assert.equal(r.why, 'done');
  assert.equal(r.open, 0, 'returned trade needs no further follow');
  assert.equal(W.records()[0].state, 'returned');
  assert.equal(W.records()[0].preimage, undefined);
  assert.ok(W.posts.some((p) => p.path === 'release' && p.by === 'background'), 'background released cancelled swap');
});

test('hold-mode BTC buy: local payStatus none does not abandon a swap desk already locked, and adopts operator preimage', async (t) => {
  let deskState = 'locked';
  const W = await holdWorld(t, { hold: true, invoiceTtlS: 300, barkNext: 'held', deskPaidState: () => deskState });
  await W.sw.kick('unlock');
  const q = await W.popup.quote({ payAsset: 'BTC', receiveAsset: X, amount: '20125' });
  assert.ok(q.ok, q.why);
  await W.popup.confirm(q.choice, q.ticket);
  await W.closePopup();

  // Local Bark store reset -> payStatus returns 'none', but desk says 'locked'.
  W.bark.holds = false;
  W.bark.paid = false;
  await W.sw.kick('popup-closed');
  assert.equal(W.records()[0].state, 'sent', 'never abandons while desk holds/locked');

  // Operator delivers preimage via leaf wallet sync -> background adopts and claims.
  deskState = 'settled';
  W.L.locks[0].state = 'held';
  W.L.locks[0].preimage = P;
  await W.sw.kick('timer');
  assert.equal(W.records()[0].preimage, P);
  assert.equal(W.records()[0].receiveState, 'received');
});

test('v1 fallback: desk omitting hold stays in waiting after popup confirm and background pays with wait: true once ready', async (t) => {
  const W = await holdWorld(t, { hold: false, invoiceTtlS: 7200, barkNext: 'complete' });
  await W.sw.kick('unlock');
  const q = await W.popup.quote({ payAsset: 'BTC', receiveAsset: X, amount: '20125' });
  assert.ok(q.ok, q.why);
  const rec = await W.popup.confirm(q.choice, q.ticket);
  assert.equal(rec.hold, undefined);
  assert.equal(rec.state, 'waiting', 'v1 waits for desk lock before paying BTC');
  assert.equal(W.bark.payArgs.length, 0);

  await W.closePopup();
  // Desk locks htlc-2 -> background sees lock_ready, pays BTC with blocking wait: true, claims and settles.
  W.L.locks[0].state = 'held';
  await W.sw.kick('popup-closed');
  assert.equal(W.bark.payArgs.length, 1);
  assert.equal(W.bark.payArgs[0].wait, true, 'v1 uses blocking wait: true');
  assert.equal(W.records()[0].preimage, P);
  assert.equal(W.records()[0].receiveState, 'received');

  W.L.parts.forEach((p) => { p.state = 'released'; p.new_leaves = [{ state: 'live' }]; });
  await W.sw.kick('timer');
  assert.equal(W.records()[0].state, 'settled');
});

test('wallet lock mid-pass during /v1/btc/paid aborts fetch and never overwrites persisted trade state', async (t) => {
  const paidStarted = deferred();
  const paidGate = deferred();
  let seenSignal = null;
  const W = await holdWorld(t, {
    hold: true, invoiceTtlS: 300, barkNext: 'held',
    onPaidFetch: (body, init) => {
      seenSignal = init.signal;
      paidStarted.open();
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (init.signal?.aborted) { onAbort(); return; }
        init.signal?.addEventListener('abort', onAbort, { once: true });
        paidGate.p.then(() => {
          init.signal?.removeEventListener('abort', onAbort);
          resolve({ ok: true, status: 200, json: async () => ({ swap: body.swap, state: 'locked' }) });
        });
      });
    },
  });
  await W.sw.kick('unlock');
  const q = await W.popup.quote({ payAsset: 'BTC', receiveAsset: X, amount: '20125' });
  assert.ok(q.ok, q.why);
  await W.popup.confirm(q.choice, q.ticket);
  await W.closePopup();

  // Simulate local Bark store reset ('none') while desk holds the swap; lock mid-/v1/btc/paid.
  W.bark.holds = false;
  W.bark.paid = false;
  const pass = W.sw.kick('popup-closed');
  await paidStarted.p;
  assert.equal(seenSignal.aborted, false);

  const writesBeforeLock = W.store.writes.length;
  await W.sw.stop('lock');
  W.setUnlocked(false);
  assert.equal(seenSignal.aborted, true, 'lock aborts in-flight /v1/btc/paid fetch');
  const res = await pass;
  assert.equal(res.why, 'stopped');
  // Let any unwinding promise settle and verify ZERO storage writes happened after lock.
  await W.drain();
  assert.equal(W.store.writes.length, writesBeforeLock, 'no storage write after wallet lock');
  assert.equal(W.records()[0].state, 'sent', 'stopped pass cannot persist returned over a live hold swap');
  assert.equal(W.posts.some((p) => p.path === 'release' && p.by === 'background'), false, 'stopped pass sends no /release');

  // Unlock after desk settled -> background picks up and finishes cleanly.
  W.L.locks[0].state = 'held';
  W.bark.paid = true;
  W.setUnlocked(true);
  await W.sw.kick('unlock');
  assert.equal(W.records()[0].preimage, P);
  assert.equal(W.records()[0].receiveState, 'received');
});

test('service-worker restart mid-/v1/btc/paid prevents stale pass from persisting returned', async (t) => {
  const paidStarted = deferred();
  const paidGate = deferred();
  const W = await holdWorld(t, {
    hold: true, invoiceTtlS: 300, barkNext: 'held',
    onPaidFetch: async (body) => {
      paidStarted.open();
      await paidGate.p;
      return { ok: true, status: 200, json: async () => ({ swap: body.swap, state: 'cancelled' }) };
    },
  });
  await W.sw.kick('unlock');
  const q = await W.popup.quote({ payAsset: 'BTC', receiveAsset: X, amount: '20125' });
  await W.popup.confirm(q.choice, q.ticket);
  await W.closePopup();

  // Bark reports 'none' and /v1/btc/paid is in flight when the service worker restarts.
  W.bark.holds = false;
  W.bark.paid = false;
  const pass = W.sw.kick('popup-closed');
  await paidStarted.p;
  const writesBeforeRestart = W.store.writes.length;
  W.restartSw();
  paidGate.open();
  const res = await pass;
  await W.drain();
  assert.equal(res.why, 'stopped');
  assert.equal(W.store.writes.length, writesBeforeRestart, 'stale pass writes nothing after SW restart');
  assert.equal(W.records()[0].state, 'sent', 'record stays open for the new service worker to follow');
});

test('fire-and-forget /v1/btc/paid nudge survives normal pass completion and still aborts on wallet lock', async (t) => {
  const gates = [];
  const signals = [];
  let completed = 0;
  const W = await holdWorld(t, {
    hold: true, invoiceTtlS: 300, barkNext: 'held',
    onPaidFetch: (body, init) => {
      const g = deferred();
      gates.push(g);
      signals.push(init.signal);
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (init.signal?.aborted) { onAbort(); return; }
        init.signal?.addEventListener('abort', onAbort, { once: true });
        g.p.then(() => {
          init.signal?.removeEventListener('abort', onAbort);
          completed++;
          resolve({ ok: true, status: 200, json: async () => ({ swap: body.swap, state: 'awaiting_hold' }) });
        });
      });
    },
  });
  await W.sw.kick('unlock');
  const q = await W.popup.quote({ payAsset: 'BTC', receiveAsset: X, amount: '20125' });
  await W.popup.confirm(q.choice, q.ticket);
  await W.closePopup();

  // Pass 1 completes normally while /v1/btc/paid is still in flight -> signal stays alive and nudge delivers.
  const r1 = await W.sw.kick('popup-closed');
  assert.equal(r1.why, 'done');
  await until(() => signals.length === 1, 'delayed /v1/btc/paid to start');
  assert.equal(signals[0].aborted, false, 'normal pass completion must not abort fire-and-forget nudge');
  gates[0].open();
  await until(() => completed === 1, 'delayed /v1/btc/paid to finish');

  // Pass 2: lock while delayed fire-and-forget nudge is in flight -> signal aborts immediately.
  const r2 = await W.sw.kick('timer');
  assert.equal(r2.why, 'done');
  await until(() => signals.length === 2, 'second delayed /v1/btc/paid to start');
  assert.equal(signals[1].aborted, false);
  await W.sw.stop('lock');
  assert.equal(signals[1].aborted, true, 'wallet lock aborts lingering fire-and-forget nudge');
});

test('leaf queue does not share a read across an intervening write at the same or higher priority', async () => {
  const firstGate = deferred();
  let lockState = 'held';
  const ran = [];
  const q = createQueue({
    send: async (_op, args) => {
      ran.push(args.command);
      if (args.command === 'info') { await firstGate.p; return { ok: true }; }
      if (args.command === 'locks') return [{ hash: H, state: lockState }];
      if (args.command === 'lock_preimage') { lockState = 'claimed'; return { state: 'claimed' }; }
      return {};
    },
  });
  const pInfo = q.call('run', { command: 'info', args: {} }, UPKEEP, { share: true });
  const pBefore = q.call('run', { command: 'locks', args: {} }, UPKEEP, { share: true });
  const pWrite = q.call('run', { command: 'lock_preimage', args: { hash: H, preimage: P } }, UPKEEP, { share: false });
  const pAfter = q.call('run', { command: 'locks', args: {} }, UPKEEP, { share: true });
  firstGate.open();
  const [, before, , after] = await Promise.all([pInfo, pBefore, pWrite, pAfter]);
  assert.equal(before[0].state, 'held');
  assert.equal(after[0].state, 'claimed', 'same-priority post-write locks read must not share pre-write result');
  assert.deepEqual(ran, ['info', 'locks', 'lock_preimage', 'locks']);

  // Intervening higher-priority write also breaks sharing between identical UPKEEP reads.
  const gate2 = deferred();
  const ran2 = [];
  let v = 'v1';
  const q2 = createQueue({
    send: async (_op, args) => {
      ran2.push(args.command);
      if (args.command === 'info') { await gate2.p; return { ok: true }; }
      if (args.command === 'locks') return v;
      if (args.command === 'lock_preimage') { v = 'v2'; return {}; }
      return {};
    },
  });
  const b0 = q2.call('run', { command: 'info', args: {} }, UPKEEP, { share: true });
  const rA = q2.call('run', { command: 'locks', args: {} }, UPKEEP, { share: true });
  const wP = q2.call('run', { command: 'lock_preimage', args: {} }, PERSON, { share: false });
  const rB = q2.call('run', { command: 'locks', args: {} }, UPKEEP, { share: true });
  gate2.open();
  const [, vA, , vB] = await Promise.all([b0, rA, wP, rB]);
  assert.equal(vA, 'v2');
  assert.equal(vB, 'v2');
  assert.equal(q2.stats().shared, 0, 'higher-priority intervening write prevents read sharing');
  assert.deepEqual(ran2, ['info', 'lock_preimage', 'locks', 'locks']);
});

test('hold-buy leaf queries are classified read-only in offscreen-leaves and leaf-deadline', () => {
  const host = read('offscreen-leaves.js');
  const readsDecl = host.slice(host.indexOf('const READS = new Set(['), host.indexOf(']);', host.indexOf('const READS = new Set([')) + 3);
  for (const cmd of ['locks', 'lock_ready', 'lightning_receive_ready', 'coin_places']) {
    assert.equal(isReadOnly('run', { command: cmd }), true, cmd + ' is read-only in leaf-deadline');
    assert.equal(commandDeadline('run', { command: cmd }), 60_000, cmd + ' gets 60s read deadline');
    assert.ok(readsDecl.includes(`'${cmd}'`), cmd + ' is in offscreen-leaves READS');
  }
  for (const cmd of ['lock_request', 'lock_paid', 'lock_unpaid', 'lock_preimage']) {
    assert.equal(isReadOnly('run', { command: cmd }), false, cmd + ' remains a write command');
    assert.equal(commandDeadline('run', { command: cmd }), 600_000, cmd + ' keeps write deadline');
  }
});
