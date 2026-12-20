// What earlier versions of the extension kept to finish a join later is dropped at the worker's
// start, for every staking key this browser has held, and each wallet's popup says so once, only
// to the wallet it belonged to (src/stake-store.js). Run as the worker runs it, on a store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropLegacyJoins, claimLegacyNotice, keyedStore, migrateOldNotes, validKnownRecord } from '../src/stake-store.js';
import * as SR from '../vendor/stake-records.js';

function memStore(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k),
    key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; }, map: m,
  };
}
const A = '02' + 'aa'.repeat(32), B = '03' + 'bb'.repeat(32);
const scriptOf = (h) => '0014' + h.repeat(20);
// A payment whose output 0 pays `script` (enough of a transaction for parseTx).
function paymentTo(script) {
  const n = script.length / 2;
  return '02000000' + '00' + '01' + '11'.repeat(32) + '00000000' + '00' + 'ffffffff'
    + '01' + '01' + '22'.repeat(32) + '01' + '0000000005f5e100' + '00' + n.toString(16).padStart(2, '0') + script + '00000000';
}

test('every staking key\'s stored join is dropped at start, and its own popup says so once', () => {
  const base = memStore({
    [`swk.sequentia.pendingDelegation.${A}`]: JSON.stringify({ createTxid: 'c1', authHex: 'ff' }),
    [`swk.sequentia.retiredJoin.${B}`]: JSON.stringify({ txid: 't', replaces: 'c2' }),
    'ext.stakes.x': '[]',
  });
  assert.equal(dropLegacyJoins(base), 2);
  assert.ok(![...base.map.keys()].some((k) => k.startsWith('swk.sequentia.pendingDelegation') || k.startsWith('swk.sequentia.retiredJoin')),
    'nothing that can be sent is kept');
  assert.equal(base.getItem('ext.stakes.x'), '[]', 'nothing else is touched');
  // Noted in the shared module's list under each key; said once the chain shows that join's record
  // neither mined nor waiting (stakingState marks it ready), so it is held, not said, until then.
  const listOf = (pub) => JSON.parse(base.getItem(`${SR.NOTICE_KEY}.${pub}`) || '[]');
  assert.deepEqual(listOf(A), [{ kind: 'earlier', txid: null }], 'a txid that is not one is not kept');
  assert.deepEqual(listOf(B), [{ kind: 'earlier', txid: null }]);
  assert.deepEqual(SR.takeNotice({ store: keyedStore(base, A), stakerPublicKey: () => A }), [], 'not said before the chain is read');
  assert.equal(dropLegacyJoins(base), 0, 'nothing more at the next start');
});

test('the released version\'s join (one, unkeyed): dropped, its bytes not kept, said only to the wallet it paid', () => {
  const C9 = 'c9'.repeat(32);
  const base = memStore({ 'swk.sequentia.pendingDelegation': JSON.stringify({ createTxid: C9, authHex: paymentTo(scriptOf('44')), coinVout: 0, createHex: 'beef' }) });
  assert.equal(dropLegacyJoins(base), 1);
  assert.equal(base.getItem('swk.sequentia.pendingDelegation'), null);
  assert.doesNotMatch([...base.map.values()].join(), /beef|5f5e100/, 'no transaction bytes kept');
  const listOf = (pub) => JSON.parse(base.getItem(`${SR.NOTICE_KEY}.${pub}`) || '[]');
  const other = { store: keyedStore(base, B), stakerScript: () => scriptOf('55'), stakerPublicKey: () => B };
  claimLegacyNotice(other, base);
  assert.deepEqual(listOf(B), [], 'not noted for another wallet');
  const mine = { store: keyedStore(base, A), stakerScript: () => scriptOf('44'), stakerPublicKey: () => A };
  claimLegacyNotice(mine, base);
  assert.deepEqual(listOf(A), [{ kind: 'earlier', txid: C9 }]);
  claimLegacyNotice(mine, base);
  assert.deepEqual(listOf(A), [{ kind: 'earlier', txid: C9 }], 'noted once');
});

test('the notes are the shared module\'s, under each staking key, and go with a removed wallet', () => {
  const base = memStore();
  // What the shared module writes passes through the keyed store as it is.
  keyedStore(base, A).setItem(`${SR.LAST_RECORD_KEY}.${A}`, '1');
  keyedStore(base, A).setItem(`${SR.NOTICE_KEY}.${A}`, '[]');
  keyedStore(base, B).setItem(`${SR.LAST_RECORD_KEY}.${B}`, '2');
  assert.deepEqual([...base.map.keys()].sort(), [`${SR.LAST_RECORD_KEY}.${A}`, `${SR.NOTICE_KEY}.${A}`, `${SR.LAST_RECORD_KEY}.${B}`].sort());
  SR.forgetStakeNotes(base, A);
  assert.deepEqual([...base.map.keys()], [`${SR.LAST_RECORD_KEY}.${B}`], 'only the removed wallet\'s');
});

// Notes written under the earlier rules, read by one stated rule (src/stake-store.js
// migrateOldNotes): a join's coin in a block funds it alone; a coin from a payment makes that
// payment the join's (its coins read from its bytes); a payment no one knows drops the note; no
// answer leaves it for the next reading. The shared module then reads every note as its own.
const T = 'ab'.repeat(32), C = 'cd'.repeat(32), P = 'ef'.repeat(32), M = '12'.repeat(32);
const oldJoin = (over = {}) => ({ txid: T, expiry: 200, at: 56, kind: 'join', signer: B, tried: true, sent: false, spends: { txid: C, vout: 0 }, ...over });
function explorer(map) {
  return async (path) => {
    if (!(path in map)) return { ok: false, status: 404, json: async () => null, text: async () => '' };
    const v = map[path];
    if (v === 'fail') throw new TypeError('Failed to fetch');
    return { ok: true, status: 200, json: async () => v, text: async () => String(v) };
  };
}
// A payment spending coin P:3, paying its second output (enough of a transaction for parseTx).
const payHex = '02000000' + '00' + '01' + P.match(/../g).reverse().join('') + '03000000' + '00' + 'ffffffff'
  + '01' + '01' + '22'.repeat(32) + '01' + '0000000005f5e100' + '00' + '16' + '0014' + 'aa'.repeat(20) + '00000000';
test('a note written under the earlier rules is migrated by one rule, or dropped; never left unreadable', async () => {
  const ctxOf = (base, esplora) => ({ store: keyedStore(base, A), stakerPublicKey: () => A, esplora });
  const noteOf = (base) => JSON.parse(base.getItem(`${SR.LAST_RECORD_KEY}.${A}`) || 'null');
  // Its coin in a block: funded by that coin alone.
  let base = memStore({ [`${SR.LAST_RECORD_KEY}.${A}`]: JSON.stringify(oldJoin()) });
  assert.equal(await migrateOldNotes(ctxOf(base, explorer({ [`/tx/${C}/status`]: { confirmed: true, block_height: 50 } }))), 1);
  assert.deepEqual(noteOf(base), { ...oldJoin(), pay: null, payIns: [] });
  // Its coin made by a payment not in a block: that payment, and the coins it spends, from its bytes.
  base = memStore({ [`${SR.LAST_RECORD_KEY}.${A}`]: JSON.stringify(oldJoin()) });
  await migrateOldNotes(ctxOf(base, explorer({ [`/tx/${C}/status`]: { confirmed: false } })), [{ txid: C, hex: payHex }]);
  assert.deepEqual(noteOf(base), { ...oldJoin(), pay: C, payIns: [{ txid: P, vout: 3 }] }, 'from the wallet\'s own transaction');
  base = memStore({ [`${SR.LAST_RECORD_KEY}.${A}`]: JSON.stringify(oldJoin()) });
  await migrateOldNotes(ctxOf(base, explorer({ [`/tx/${C}/status`]: { confirmed: false }, [`/tx/${C}/hex`]: payHex })));
  assert.deepEqual(noteOf(base).payIns, [{ txid: P, vout: 3 }], 'or from the explorer');
  // A payment no one knows: no record of it can be mined, so the note goes.
  base = memStore({ [`${SR.LAST_RECORD_KEY}.${A}`]: JSON.stringify(oldJoin()) });
  await migrateOldNotes(ctxOf(base, explorer({})));
  assert.equal(noteOf(base), null);
  // No answer: left as it was, for the next reading.
  base = memStore({ [`${SR.LAST_RECORD_KEY}.${A}`]: JSON.stringify(oldJoin()) });
  assert.equal(await migrateOldNotes(ctxOf(base, explorer({ [`/tx/${C}/status`]: 'fail', [`/tx/${C}/hex`]: 'fail' }))), 0);
  assert.deepEqual(noteOf(base), oldJoin());
  // A move's note, and an earlier one beside the newest: each by the same rule, in order.
  const move = { txid: M, expiry: 300, at: 60, kind: 'move', signer: B, spends: { txid: T, vout: 0 }, ended: { by: 'record', txid: M } };
  base = memStore({ [`${SR.LAST_RECORD_KEY}.${A}`]: JSON.stringify(move), [`${SR.EARLIER_RECORDS_KEY}.${A}`]: JSON.stringify([oldJoin()]) });
  await migrateOldNotes(ctxOf(base, explorer({ [`/tx/${C}/status`]: { confirmed: true } })));
  assert.deepEqual(noteOf(base), { ...move, pay: null, payIns: [] });
  assert.deepEqual(JSON.parse(base.getItem(`${SR.EARLIER_RECORDS_KEY}.${A}`)), [{ ...oldJoin(), pay: null, payIns: [] }]);
  // A note that names no coin (an earlier build's): dropped, the others kept.
  base = memStore({ [`${SR.LAST_RECORD_KEY}.${A}`]: JSON.stringify({ txid: T, expiry: 9, at: 1, kind: 'join', signer: B, sent: true }),
                    [`${SR.EARLIER_RECORDS_KEY}.${A}`]: JSON.stringify([{ ...oldJoin({ txid: M }), pay: null, payIns: [] }]) });
  await migrateOldNotes(ctxOf(base, explorer({})));
  assert.equal(noteOf(base).txid, M, 'the coinless note dropped; the one that names its coin kept');
  // The module reads the migrated notes from the earlier build's two values once, then keeps them as
  // one value: a coinless note left unmigrated would make every reading "could not read".
  base = memStore({ [`${SR.LAST_RECORD_KEY}.${A}`]: JSON.stringify(oldJoin()),
                    [`${SR.EARLIER_RECORDS_KEY}.${A}`]: JSON.stringify([{ txid: M, expiry: 9, at: 1, kind: 'join', signer: B, sent: true }]) });
  assert.deepEqual(SR.liveNoteTxids(ctxOf(base, null)), [], 'before: one coinless note makes the notes unreadable');
  await migrateOldNotes(ctxOf(base, explorer({ [`/tx/${C}/status`]: { confirmed: true } })));
  assert.deepEqual(SR.liveNoteTxids(ctxOf(base, null)), [T], 'after: readable, the coinless one gone');
  // A note already under the rule is not touched; nothing is asked.
  base = memStore({ [`${SR.LAST_RECORD_KEY}.${A}`]: JSON.stringify({ ...oldJoin(), pay: null, payIns: [] }) });
  assert.equal(await migrateOldNotes(ctxOf(base, async () => { throw new Error('asked'); })), 0);
  // What remains, the notes and the released version's join, goes with a removed wallet.
  base.setItem(`${SR.EARLIER_RECORDS_KEY}.${A}`, '[]'); base.setItem(`${SR.NOTICE_KEY}.${A}`, '[]');
  SR.forgetStakeNotes(base, A);
  assert.deepEqual([...base.map.keys()], [], 'the newest note, the earlier ones and the notices all go');
});

test('the worker\'s storage keeps every key the module writes across a restart', async () => {
  const saved = {};
  globalThis.chrome = { storage: { local: { set: async (o) => Object.assign(saved, JSON.parse(JSON.stringify(o))), get: async (k) => ({ [k]: saved[k] }) } } };
  const had = globalThis.localStorage; delete globalThis.localStorage;
  try {
    const shim = await import('../src/shim.js?first');
    globalThis.localStorage.setItem(`${SR.LAST_RECORD_KEY}.${A}`, '{"txid":"x"}');
    globalThis.localStorage.setItem(`${SR.EARLIER_RECORDS_KEY}.${A}`, '[{"txid":"y"}]');
    await new Promise((r) => setTimeout(r, 0));
    // A new worker: a fresh shim, hydrated from what was written.
    delete globalThis.localStorage;
    const again = await import('../src/shim.js?second');
    await again.hydrateShim();
    assert.equal(globalThis.localStorage.getItem(`${SR.EARLIER_RECORDS_KEY}.${A}`), '[{"txid":"y"}]');
    assert.equal(globalThis.localStorage.getItem(`${SR.LAST_RECORD_KEY}.${A}`), '{"txid":"x"}');
    assert.ok(shim);
  } finally { globalThis.localStorage = had; delete globalThis.chrome; }
});

// The kit's client reports an explorer's refusal as "<url>/tx returned HTTP <status>: <words>"; the
// staking module reads the words alone, as this network's explorer gives them (no code).
test('a refusal reaches the staking module in the explorer\'s own words; anything else as it was', async () => {
  const { explorerWords } = await import('../src/stake-texts.js');
  const said = 'https://sequentiatestnet.com/api/tx returned HTTP 400: insufficient fee, rejecting replacement abc; new feerate 0.00002005 RFU/kvB <= old feerate 0.00002005 RFU/kvB';
  assert.equal(explorerWords(said), 'insufficient fee, rejecting replacement abc; new feerate 0.00002005 RFU/kvB <= old feerate 0.00002005 RFU/kvB');
  assert.equal(SR.answerClass(new Error(explorerWords(said))).kind, 'conflict', 'R5: the network holds an earlier step');
  assert.equal(SR.answerClass(new Error(said)).kind, 'unknown', 'read as the kit says it, it would be no answer');
  assert.equal(SR.answerClass(new Error(explorerWords('http://x/tx returned HTTP 400: bad-txns-inputs-missingorspent'))).kind, 'refused');
  assert.equal(explorerWords('Failed to fetch'), 'Failed to fetch', 'no answer stays no answer');
  assert.equal(SR.answerClass(new Error(explorerWords('Failed to fetch'))).kind, 'unknown');
});

// An explorer passes a node's refusal on in one of two forms: its last line ("insufficient fee, …"),
// or as JSON ("sendrawtransaction RPC error: {"code":-26,"message":"…"}"); the kit's client wraps
// either as "<url>/tx returned HTTP 400: …". Both go through the host's two points where a refusal
// passes, run here as written: the staking ctx's broadcast (src/staking.js), whose error the module
// reads, and the popup's wayOutWords, for the way out. A conflict in either form gives R5's sentence.
test('a refusal in either form reaches the module whole; a conflict in either gives R5\'s sentence', async () => {
  const fs = await import('node:fs');
  const { explorerWords } = await import('../src/stake-texts.js');
  const { STAKE_WORDS } = await import('../vendor/stake-words.js');
  const staking = fs.readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  const popup = fs.readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
  const records = fs.readFileSync(new URL('../vendor/stake-records.js', import.meta.url), 'utf8');
  const slice = (src, from, to) => { const a = src.indexOf(from); assert.ok(a >= 0, from); const b = src.indexOf(to, a); assert.ok(b > a, to); return src.slice(a, b + to.length); };
  // The ctx's broadcast, as written.
  const bc = slice(staking, 'broadcast: async (hex) => {', '\n    },').replace(/^broadcast: /, '').replace(/,$/, '');
  const broadcastVia = (thrown) => new Function('broadcastOwnHex', 'explorerWords', `return ${bc};`)(async () => { throw thrown; }, explorerWords);
  // The module's reading of a failed send, as written (sendFailed), with a store to keep its sentence.
  const sf = slice(records, 'function sendFailed(ctx, kind, e, tip){', '\n}\n');
  const kept = new Map();
  const sendFailed = new Function('answerClass', 'STAKE_WORDS', 'reasonWords', 'writeStore', 'answerKey', `${sf}\nreturn sendFailed;`)(
    SR.answerClass, STAKE_WORDS, (w) => w, (ctx, k, v) => kept.set(k, v), () => 'answer');
  // The popup's way-out reading, as written, the way out just pressed.
  const wo = slice(popup, 'function wayOutWords(e) {', '\n}\n');
  const wayOutWords = new Function('wayOutAt', 'WAY_OUT_MS', 'answerClass', 'explorerWords', 'SW', `${wo}\nreturn wayOutWords;`)(
    Date.now(), 600_000, SR.answerClass, explorerWords, STAKE_WORDS);

  const line = 'insufficient fee, rejecting replacement abc; new feerate 0.00002005 RFU/kvB <= old feerate 0.00002005 RFU/kvB';
  const forms = {
    'its last line': line,
    'as JSON': `sendrawtransaction RPC error: {"code":-26,"message":"${line}"}`,
  };
  for (const [name, form] of Object.entries(forms)) {
    const kit = `https://sequentiatestnet.com/api/tx returned HTTP 400: ${form}`;
    let e; try { await broadcastVia(new Error(kit))('00'); } catch (x) { e = x; }
    assert.equal(e.message, form, `${name}: the module gets the explorer's words, whole`);
    const a = SR.answerClass(e);
    assert.equal(a.kind, 'conflict', `${name}: read as the network holding an earlier step`);
    assert.equal(a.words, line, `${name}: the node's words`);
    kept.clear();
    const out = sendFailed({}, 'join', e, 7);
    assert.equal(out.message, STAKE_WORDS.earlierHeld, `${name}: R5's sentence for a pool step`);
    assert.deepEqual(kept.get('answer'), { text: STAKE_WORDS.earlierHeld, tip: 7 }, `${name}: kept until a later block`);
    assert.equal(wayOutWords(new Error(kit)), STAKE_WORDS.earlierHeld, `${name}: R5's sentence for the way out`);
    // A refusal that is not a conflict, in the same form: read as refused, not as no answer.
    const bad = form.replace(line, 'bad-txns-inputs-missingorspent');
    let r; try { await broadcastVia(new Error(`https://x/api/tx returned HTTP 400: ${bad}`))('00'); } catch (x) { r = x; }
    assert.deepEqual(SR.answerClass(r), { kind: 'refused', words: 'bad-txns-inputs-missingorspent' }, `${name}: a refusal`);
    assert.equal(wayOutWords(new Error(`https://x/api/tx returned HTTP 400: ${bad}`)), null, `${name}: not R5's sentence`);
  }
  // An error with no explorer answer passes as it was, and is no answer.
  const none = new Error('Failed to fetch');
  let n; try { await broadcastVia(none)('00'); } catch (x) { n = x; }
  assert.equal(n, none);
  assert.equal(sendFailed({}, 'join', n, 7).code, 'no-answer');
});

test('validKnownRecord accepts only a 64-hex txid and non-negative safe integer vout', () => {
  const txid = 'a'.repeat(64);
  assert.deepEqual(validKnownRecord({ txid, vout: 0 }), { txid, vout: 0 });
  assert.deepEqual(validKnownRecord({ txid, vout: 3, pub: A }), { txid, vout: 3 });
  assert.deepEqual(validKnownRecord({ txid, vout: '2' }), { txid, vout: 2 });
  assert.deepEqual(validKnownRecord({ txid, vout: Number.MAX_SAFE_INTEGER }), { txid, vout: Number.MAX_SAFE_INTEGER });
  for (const bad of [
    null, undefined, 'x', {},
    { txid: 'A'.repeat(64), vout: 0 },
    { txid: 'a'.repeat(63), vout: 0 },
    { txid: 'z'.repeat(64), vout: 0 },
    { txid, vout: -1 },
    { txid, vout: 1.5 },
    { txid, vout: Number.MAX_SAFE_INTEGER + 1 },
    { txid, vout: 1e20 },
    { txid, vout: '9007199254740992' },
    { txid, vout: null },
    { txid, vout: undefined },
    { txid, vout: '' },
    { txid, vout: false },
    { txid, vout: true },
    { txid, vout: ' 0 ' },
  ]) {
    assert.equal(validKnownRecord(bad), null, JSON.stringify(bad));
  }
});

test('migrateOldNotes and claimLegacyNotice stay lazy and safe when no wallet key is loaded', async () => {
  const base = memStore();
  let walletTxsCalls = 0;
  const ctx = {
    store: keyedStore(base, () => A),
    stakerPublicKey: () => A,
    stakerScript: () => scriptOf('44'),
    esplora: async () => { throw new Error('should not be called'); },
  };
  assert.equal(await migrateOldNotes(ctx, () => { walletTxsCalls++; return []; }), 0);
  assert.equal(walletTxsCalls, 0, 'walletTxs getter is not called when there are no old notes');

  const lockedCtx = {
    store: keyedStore(base, () => null),
    stakerPublicKey: () => null,
    stakerScript: () => null,
    esplora: async () => { throw new Error('should not be called'); },
  };
  assert.equal(await migrateOldNotes(lockedCtx, () => { walletTxsCalls++; return []; }), 0);
  assert.equal(walletTxsCalls, 0, 'locked wallet does not call walletTxs');
  claimLegacyNotice(lockedCtx, base);
});

test('stakeCtx wires delegation from explorerOrigin(ESPLORA), knownRecord per key, lazy walletTxs, and null staker key when locked', async () => {
  const fs = await import('node:fs');
  const staking = fs.readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  const sliceFn = (name) => {
    const a = staking.indexOf(name);
    assert.ok(a >= 0, name);
    return staking.slice(a, staking.indexOf('\n}\n', a) + 3);
  };
  // migrateOldNotes passes walletTxList lazily rather than invoking it eagerly.
  assert.match(sliceFn('async function migrateOldNotes('), /migrateNotes\(ctx, walletTxList\)/);
  assert.doesNotMatch(sliceFn('async function migrateOldNotes('), /migrateNotes\(ctx, walletTxList\(\)\)/);

  const src = [
    'const hexOf = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");',
    'const stakesKey = (pub) => "ext.stakes." + pub;',
    sliceFn('function currentStakerKey('),
    sliceFn('export function stakerScript(').replace(/^export /, ''),
    sliceFn('export function stakeCtx(').replace(/^export /, ''),
    'return { stakeCtx, setLast: (v) => { lastInForce = v; } };',
  ].join('\n');

  const makeHarness = ({ signer, esploraUrl, last = null, fetchFn = null, walletTxs = () => [] }) => {
    const fetched = [];
    const base = memStore();
    let signerRef = signer;
    const h = new Function(
      'getSigner', 'getWollet', 'getMnemonic', 'getNetwork', 'getPolicyHex', 'withWollet',
      'broadcastOwnHex', 'syncFresh', 'walletTxList', 'ownUnconfirmed',
      'signAuthorization', 'planAuthorization', 'signPlannedAuthorization',
      'btc', 'lwk', 'ESPLORA', 'BASE', 'RECORDS_V2_HEIGHT', 'UNBOND_ANCHOR_DEPTH',
      'RATES', 'stakingFeeRate', 'stakingPolicyRate', 'statementRuleHeight', 'tipHeight',
      'anchorOf', 'explorerWords', 'stakeRecords', 'keyedStore', 'validKnownRecord',
      'fetch', 'globalThis', 'lastInForce',
      src,
    )(
      () => signerRef, () => null, () => null, () => ({}), () => 'policy', (f) => f(),
      async () => ({ txid: '0'.repeat(64) }), async () => {}, walletTxs, () => () => false,
      async () => ({}), async () => ({}), async () => ({}),
      { p2wpkh: () => ({ script: new Uint8Array(22) }) }, {}, esploraUrl, 'https://wrong-separate-origin.example', null, 2016,
      { read: true }, () => 2000, () => 100000000, () => null, async () => 50,
      async () => null, (m) => String(m), SR, keyedStore, validKnownRecord,
      fetchFn || (async (url, opts) => { fetched.push({ url, opts }); return { ok: true, status: 200 }; }),
      { localStorage: base }, last,
    );
    return { ...h, fetched, setSigner: (s) => { signerRef = s; } };
  };

  // 1. Locked / no signer: stakerPublicKey() and stakerScript() return null, never TypeError.
  const locked = makeHarness({ signer: null, esploraUrl: 'https://explorer.example/api' });
  const lockedCtx = locked.stakeCtx();
  assert.equal(lockedCtx.stakerPublicKey(), null);
  assert.equal(lockedCtx.stakerScript(), null);
  assert.equal(lockedCtx.knownRecord(), null);
  assert.equal(await SR.findDelegation(lockedCtx), null);

  // 2. Unexpected TypeError from signer.stakerPublicKey() propagates (never swallowed as null).
  const broken = makeHarness({
    signer: { stakerPublicKey() { throw new TypeError('signer internal bug'); } },
    esploraUrl: 'https://explorer.example/api',
  });
  assert.throws(() => broken.stakeCtx(), TypeError);
  assert.throws(() => broken.stakeCtx(), /signer internal bug/);

  // 3. delegation(controller) derives origin from ESPLORA via explorerOrigin, never from BASE.
  let walletTxsCalls = 0;
  const txid = 'b'.repeat(64);
  const open = makeHarness({
    signer: { stakerPublicKey: () => A },
    esploraUrl: 'https://explorer.example/api/',
    last: { pub: A, txid, vout: 1 },
    walletTxs: () => { walletTxsCalls++; return []; },
  });
  const openCtx = open.stakeCtx();
  await openCtx.delegation(A);
  assert.equal(open.fetched.length, 1);
  assert.equal(open.fetched[0].url, `https://explorer.example/delegation/${A}`);
  assert.deepEqual(open.fetched[0].opts, { cache: 'no-store' });
  assert.equal(walletTxsCalls, 0, 'constructing ctx and calling delegation does not invoke walletTxs');

  // 4. knownRecord() returns valid { txid, vout } for active key only, null for other key or invalid record.
  assert.deepEqual(openCtx.knownRecord(), { txid, vout: 1 });
  open.setLast({ pub: B, txid, vout: 1 });
  assert.equal(openCtx.knownRecord(), null, 'other wallet key record is never leaked');
  open.setLast({ pub: A, txid: 'not-a-txid', vout: 0 });
  assert.equal(openCtx.knownRecord(), null, 'invalid txid is rejected');
  open.setLast({ pub: A, txid, vout: -1 });
  assert.equal(openCtx.knownRecord(), null, 'negative vout is rejected');
});

test('cross-key race on lastInForce: key switch or lock mid-lookup never caches A under B, and lock clears lastInForce', async () => {
  const fs = await import('node:fs');
  const staking = fs.readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  const engine = fs.readFileSync(new URL('../src/engine.js', import.meta.url), 'utf8');
  const sliceFn = (src, name) => {
    const a = src.indexOf(name);
    assert.ok(a >= 0, name);
    return src.slice(a, src.indexOf('\n}\n', a) + 3);
  };
  const dropLineMatch = staking.match(/export function dropAllReviews\(\)[^\n]*/);
  assert.ok(dropLineMatch, 'dropAllReviews present');

  const src = [
    'const hexOf = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");',
    'const stakesKey = (pub) => "ext.stakes." + pub;',
    'const recordReviews = new Map();',
    'const reviews = new Map();',
    'let lastInForce = null;',
    'let walletGen = 0;',
    sliceFn(staking, 'function currentStakerKey('),
    sliceFn(staking, 'export function stakerScript(').replace(/^export /, ''),
    sliceFn(staking, 'export function stakeCtx(').replace(/^export /, ''),
    sliceFn(staking, 'export async function findDelegation(').replace(/^export /, ''),
    sliceFn(staking, 'export async function stakingStateNow(').replace(/^export /, ''),
    dropLineMatch[0].replace(/^export /, ''),
    'return { stakeCtx, findDelegation, stakingStateNow, dropAllReviews, getLast: () => lastInForce };',
  ].join('\n');

  const txA = 'a1'.repeat(32);
  const txB = 'b2'.repeat(32);
  let activeSigner = { stakerPublicKey: () => A };
  let releaseFind = null;
  let releaseState = null;
  let findCtxPubAfterSwitch = null;
  let stateCtxPubAfterSwitch = null;

  const h = new Function(
    'getSigner', 'getWollet', 'getMnemonic', 'getNetwork', 'getPolicyHex', 'withWollet',
    'broadcastOwnHex', 'syncFresh', 'walletTxList', 'ownUnconfirmed',
    'signAuthorization', 'planAuthorization', 'signPlannedAuthorization',
    'btc', 'lwk', 'ESPLORA', 'BASE', 'RECORDS_V2_HEIGHT', 'UNBOND_ANCHOR_DEPTH',
    'RATES', 'stakingFeeRate', 'stakingPolicyRate', 'statementRuleHeight', 'tipHeight',
    'anchorOf', 'explorerWords', 'stakeRecords', 'keyedStore', 'validKnownRecord',
    'supported', 'probeGroups', 'fetchPools', 'claimLegacyNotice', 'migrateOldNotes',
    'fetch', 'globalThis',
    src,
  )(
    () => activeSigner, () => null, () => null, () => ({}), () => 'policy', (f) => f(),
    async () => ({ txid: '0'.repeat(64) }), async () => {}, () => [], () => () => false,
    async () => ({}), async () => ({}), async () => ({}),
    { p2wpkh: (b) => ({ script: b }) }, {}, 'https://explorer.example/api', 'https://explorer.example', null, 2016,
    { read: true }, () => 2000, () => 100000000, () => null, async () => 50,
    async () => null, (m) => String(m),
    {
      explorerOrigin: SR.explorerOrigin,
      findDelegation: async (ctx) => {
        await new Promise((r) => { releaseFind = r; });
        findCtxPubAfterSwitch = ctx.stakerPublicKey();
        return { txid: txA, vout: 0, signer: B, atoms: 1000n, confirmed: true };
      },
      stakingState: async (ctx) => {
        await new Promise((r) => { releaseState = r; });
        stateCtxPubAfterSwitch = ctx.stakerPublicKey();
        return {
          state: 'in-pool', row: 4,
          record: { txid: txB, vout: 1, signer: B, atoms: 2000n, confirmed: true },
          waiting: null, family: null, answer: null, tip: 10,
        };
      },
      takeNotice: () => [],
      takeWithdrawn: () => [],
    },
    keyedStore, validKnownRecord,
    () => true, async () => [[], []], async () => null, () => {}, async () => {},
    async () => ({ ok: true, status: 200 }),
    { localStorage: memStore() },
  );

  // 1. findDelegation starts under key A, then active key switches to B before it resolves.
  const pFind = h.findDelegation(null);
  while (!releaseFind) await new Promise((r) => setTimeout(r, 0));
  activeSigner = { stakerPublicKey: () => B };
  releaseFind();
  await pFind;
  assert.equal(findCtxPubAfterSwitch, A, 'in-flight findDelegation ctx remains bound to key A');
  assert.equal(h.stakeCtx().knownRecord(), null, 'key A record is never cached under key B');
  assert.equal(h.getLast(), null, 'lastInForce is not written under switched key');

  // 2. stakingStateNow starts under key A, then active key switches to B before it resolves.
  activeSigner = { stakerPublicKey: () => A };
  const pState = h.stakingStateNow(null);
  while (!releaseState) await new Promise((r) => setTimeout(r, 0));
  activeSigner = { stakerPublicKey: () => B };
  releaseState();
  await pState;
  assert.equal(stateCtxPubAfterSwitch, A, 'in-flight stakingStateNow ctx remains bound to key A');
  assert.equal(h.stakeCtx().knownRecord(), null, 'key A stakingState record is never cached under key B');
  assert.equal(h.getLast(), null, 'lastInForce is not written under switched key');

  // 3. Normal lookup under key A caches for A, then dropAllReviews clears lastInForce on lock.
  activeSigner = { stakerPublicKey: () => A };
  releaseFind = null;
  const pOk = h.findDelegation(null);
  while (!releaseFind) await new Promise((r) => setTimeout(r, 0));
  releaseFind();
  await pOk;
  assert.deepEqual(h.stakeCtx().knownRecord(), { txid: txA, vout: 0 });
  h.dropAllReviews();
  assert.equal(h.getLast(), null, 'dropAllReviews clears lastInForce');
  assert.equal(h.stakeCtx().knownRecord(), null, 'knownRecord is null after lock');

  // 4. Engine closeWallet and openFromPhrase notify the wallet-change hook registered by staking.js.
  assert.match(engine, /export function setWalletChangeHook\(/);
  assert.match(sliceFn(engine, 'export function closeWallet('), /onWalletChange\(\)/);
  assert.match(sliceFn(engine, 'export async function openFromPhrase('), /onWalletChange\(\)/);
  assert.match(staking, /setWalletChangeHook\(dropAllReviews\)/);
});

test('oldNotesPending is scoped per staking key: pending key A migration does not block key B', async () => {
  const fs = await import('node:fs');
  const staking = fs.readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  const fnStart = staking.indexOf('async function migrateOldNotes(');
  assert.ok(fnStart >= 0, 'migrateOldNotes present');
  const fnSrc = staking.slice(fnStart, staking.indexOf('\n}\n', fnStart) + 3);
  const declMatch = staking.match(/^(?:let|const) oldNotesPending = [^\n]+;/m);
  assert.ok(declMatch, 'oldNotesPending declaration present');

  const calls = [];
  const resolvers = new Map();
  let nextErr = null;
  const migrateOldNotes = new Function('migrateNotes', 'walletTxList', `${declMatch[0]}\n${fnSrc}\nreturn migrateOldNotes;`)(
    (ctx) => {
      const pub = ctx.stakerPublicKey();
      calls.push(pub);
      if (!pub) return Promise.resolve(0);
      if (nextErr) { const e = nextErr; nextErr = null; return Promise.reject(e); }
      return new Promise((resolve) => { resolvers.set(pub, resolve); });
    },
    () => [],
  );

  const ctxA = { stakerPublicKey: () => A };
  const ctxB = { stakerPublicKey: () => B };
  const locked = { stakerPublicKey: () => null };

  // Locked wallet returns immediately without starting a migration.
  await migrateOldNotes(locked);
  assert.deepEqual(calls, [], 'locked wallet does not start a migration');

  // Key A starts migration (stays pending); second concurrent call for A deduplicates.
  const pA1 = migrateOldNotes(ctxA);
  const pA2 = migrateOldNotes(ctxA);
  assert.deepEqual(calls, [A], 'concurrent calls for key A share one migration');

  // Switch to key B while key A is still pending: key B MUST run its own migration and finish.
  let bDone = false;
  const pB = migrateOldNotes(ctxB).then(() => { bDone = true; });
  assert.deepEqual(calls, [A, B], 'key B runs its own migration while key A is pending');
  resolvers.get(B)(1);
  await pB;
  assert.equal(bDone, true, 'key B completes independently of pending key A');

  // Key A is still pending; another call for A still joins A's pending promise.
  const pA3 = migrateOldNotes(ctxA);
  assert.deepEqual(calls, [A, B], 'deleting B did not clear pending A');
  resolvers.get(A)(1);
  await Promise.all([pA1, pA2, pA3]);

  // Storage failure stays non-fatal; programming TypeError propagates cleanly.
  nextErr = new Error('QuotaExceededError');
  await migrateOldNotes(ctxA);
  nextErr = new TypeError('unexpected programming bug');
  await assert.rejects(() => migrateOldNotes(ctxA), /unexpected programming bug/);
});

test('locked wallet never reads or writes localStorage key "null" in readStakes, listStakes, or setStakeFlag', async () => {
  const fs = await import('node:fs');
  const staking = fs.readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  const sliceFn = (name) => {
    const a = staking.indexOf(name);
    assert.ok(a >= 0, name);
    return staking.slice(a, staking.indexOf('\n}\n', a) + 3);
  };

  const src = [
    'const hexOf = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");',
    'const stakesKey = (pub) => "ext.stakes." + pub;',
    'let lastInForce = null;',
    sliceFn('function currentStakerKey('),
    sliceFn('export function stakerScript(').replace(/^export /, ''),
    sliceFn('export function stakeCtx(').replace(/^export /, ''),
    sliceFn('function readStakes('),
    sliceFn('export async function listStakes(').replace(/^export /, ''),
    sliceFn('export function setStakeFlag(').replace(/^export /, ''),
    'return { stakeCtx, readStakes, listStakes, setStakeFlag };',
  ].join('\n');

  const reads = [];
  const writes = [];
  const backing = new Map([['null', JSON.stringify([{ txid: 'ff'.repeat(32), csv: 43200, atoms: '100' }])]]);
  const spyStore = {
    getItem: (k) => { reads.push(k); return backing.has(String(k)) ? backing.get(String(k)) : null; },
    setItem: (k, v) => { writes.push({ k, v }); backing.set(String(k), String(v)); },
    removeItem: (k) => { backing.delete(String(k)); },
  };

  let signerRef = null;
  let findStakesCalls = 0;
  const h = new Function(
    'getSigner', 'getWollet', 'getMnemonic', 'getNetwork', 'getPolicyHex', 'withWollet',
    'broadcastOwnHex', 'syncFresh', 'walletTxList', 'ownUnconfirmed',
    'signAuthorization', 'planAuthorization', 'signPlannedAuthorization',
    'btc', 'lwk', 'ESPLORA', 'BASE', 'RECORDS_V2_HEIGHT', 'UNBOND_ANCHOR_DEPTH',
    'RATES', 'stakingFeeRate', 'stakingPolicyRate', 'statementRuleHeight', 'tipHeight',
    'anchorOf', 'explorerWords', 'stakeRecords', 'keyedStore', 'validKnownRecord',
    'lockWords', 'heldAtoms', 'fetch', 'globalThis',
    src,
  )(
    () => signerRef, () => null, () => null, () => ({}), () => 'policy', (f) => f(),
    async () => ({ txid: '0'.repeat(64) }), async () => {}, () => [], () => () => false,
    async () => ({}), async () => ({}), async () => ({}),
    { p2wpkh: (b) => ({ script: b }) }, {}, 'https://explorer.example/api', 'https://explorer.example', null, 2016,
    { read: true }, () => 2000, () => 100000000, () => null, async () => 50,
    async () => null, (m) => String(m),
    {
      unbondingSupported: () => true,
      STAKE_CSVS: [43200],
      findStakes: async () => { findStakesCalls++; return []; },
      stakeState: async () => ({ state: 'bonded' }),
      isTimeCsv: () => false,
    },
    keyedStore, validKnownRecord,
    () => 'lock', () => 0n, async () => ({ ok: true, status: 200 }),
    { localStorage: spyStore },
  );

  // Wallet is locked: stakesKey is null, readStakes returns [], listStakes & setStakeFlag no-op.
  const lockedCtx = h.stakeCtx();
  assert.equal(lockedCtx.stakesKey, null);
  assert.deepEqual(h.readStakes(lockedCtx), []);
  const listRes = await h.listStakes();
  assert.deepEqual(listRes, { supported: true, stakes: [], tip: 0, counting: '0' });
  const flagRes = h.setStakeFlag(['aa'.repeat(32)], true);
  assert.equal(flagRes.ok, false);

  assert.equal(findStakesCalls, 0, 'locked listStakes does not scan stakes');
  assert.deepEqual(reads, [], 'locked wallet never calls getItem (including key "null")');
  assert.deepEqual(writes, [], 'locked wallet never calls setItem (including key "null")');
});

test('locked wallet touches zero localStorage keys in askedOf and answerIdle', async () => {
  const fs = await import('node:fs');
  const idleStake = await import('../vendor/idle-stake.js');
  const staking = fs.readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  const sliceFn = (name) => {
    const a = staking.indexOf(name);
    assert.ok(a >= 0, name);
    return staking.slice(a, staking.indexOf('\n}\n', a) + 3);
  };
  const askedStart = staking.indexOf('const askedOf = (ctx) => {');
  assert.ok(askedStart >= 0, 'askedOf present');
  const askedSrc = staking.slice(askedStart, staking.indexOf('};', askedStart) + 2);

  const src = [
    'const hexOf = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");',
    'const stakesKey = (pub) => "ext.stakes." + pub;',
    'let lastInForce = null;',
    sliceFn('function currentStakerKey('),
    sliceFn('export function stakerScript(').replace(/^export /, ''),
    sliceFn('export function stakeCtx(').replace(/^export /, ''),
    sliceFn('function readStakes('),
    sliceFn('export function setStakeFlag(').replace(/^export /, ''),
    askedSrc,
    sliceFn('export function answerIdle(').replace(/^export /, ''),
    'return { stakeCtx, askedOf, answerIdle };',
  ].join('\n');

  const reads = [];
  const writes = [];
  const removes = [];
  const askedNullKey = idleStake.askedKey(null);
  const backing = new Map([
    [askedNullKey, JSON.stringify({ ['aa'.repeat(32)]: { answer: 'later', at: 1 } })],
    ['null', '[]'],
  ]);
  const spyStore = {
    getItem: (k) => { reads.push(k); return backing.has(String(k)) ? backing.get(String(k)) : null; },
    setItem: (k, v) => { writes.push({ k, v }); backing.set(String(k), String(v)); },
    removeItem: (k) => { removes.push(k); backing.delete(String(k)); },
  };

  let signerRef = null;
  const h = new Function(
    'getSigner', 'getWollet', 'getMnemonic', 'getNetwork', 'getPolicyHex', 'withWollet',
    'broadcastOwnHex', 'syncFresh', 'walletTxList', 'ownUnconfirmed',
    'signAuthorization', 'planAuthorization', 'signPlannedAuthorization',
    'btc', 'lwk', 'ESPLORA', 'BASE', 'RECORDS_V2_HEIGHT', 'UNBOND_ANCHOR_DEPTH',
    'RATES', 'stakingFeeRate', 'stakingPolicyRate', 'statementRuleHeight', 'tipHeight',
    'anchorOf', 'explorerWords', 'stakeRecords', 'idleStake', 'keyedStore', 'validKnownRecord',
    'fetch', 'globalThis',
    src,
  )(
    () => signerRef, () => null, () => null, () => ({}), () => 'policy', (f) => f(),
    async () => ({ txid: '0'.repeat(64) }), async () => {}, () => [], () => () => false,
    async () => ({}), async () => ({}), async () => ({}),
    { p2wpkh: (b) => ({ script: b }) }, {}, 'https://explorer.example/api', 'https://explorer.example', null, 2016,
    { read: true }, () => 2000, () => 100000000, () => null, async () => 50,
    async () => null, (m) => String(m), SR, idleStake, keyedStore, validKnownRecord,
    async () => ({ ok: true, status: 200 }),
    { localStorage: spyStore },
  );

  const lockedCtx = h.stakeCtx();
  assert.equal(h.askedOf(lockedCtx), null);
  assert.deepEqual(
    h.answerIdle({ txids: ['aa'.repeat(32)], answer: 'take-back', withdraw: ['aa'.repeat(32)] }),
    { ok: false },
  );
  assert.deepEqual(reads, [], 'locked askedOf/answerIdle never calls getItem (including ...asked...null)');
  assert.deepEqual(writes, [], 'locked askedOf/answerIdle never calls setItem (including ...asked...null)');
  assert.deepEqual(removes, [], 'locked askedOf/answerIdle never calls removeItem');
});

test('prepareSpendReview held across A->B switch pins review to wallet A so confirmRecordReview under B throws REVIEW_MISMATCH', async () => {
  const fs = await import('node:fs');
  const { REVIEW_GONE, REVIEW_MISMATCH, WALLET_LOCKED } = await import('../src/stake-texts.js');
  const { STAKE_WORDS } = await import('../vendor/stake-words.js');
  const staking = fs.readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  const sliceFn = (name) => {
    const a = staking.indexOf(name);
    assert.ok(a >= 0, name);
    return staking.slice(a, staking.indexOf('\n}\n', a) + 3);
  };
  const dropLine = staking.match(/export function dropAllReviews\(\)[^\n]*/)[0].replace(/^export /, '');
  const shownKeysLine = staking.match(/function shownKeys\(r\)[^\n]*/)[0];
  const asDelegLine = staking.match(/const asDeleg = [^\n]*/)[0];

  const src = [
    'const hexOf = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");',
    'const stakesKey = (pub) => "ext.stakes." + pub;',
    'const recordReviews = new Map();',
    'const reviews = new Map();',
    'const REVIEW_MS = 10 * 60_000;',
    'let lastInForce = null;',
    'let walletGen = 0;',
    'let seqId = 0;',
    'const newReviewId = () => "rv-" + (++seqId);',
    asDelegLine,
    shownKeysLine,
    sliceFn('function currentStakerKey('),
    sliceFn('export function stakerScript(').replace(/^export /, ''),
    sliceFn('export function stakeCtx(').replace(/^export /, ''),
    sliceFn('function takeReview('),
    dropLine,
    sliceFn('export async function prepareSpendReview(').replace(/^export /, ''),
    sliceFn('export async function confirmRecordReview(').replace(/^export /, ''),
    'return { dropAllReviews, prepareSpendReview, confirmRecordReview, recordReviews };',
  ].join('\n');

  const POOL = '03' + '33'.repeat(32);
  const REC_TX = 'a4'.repeat(32);
  let activeSigner = { stakerPublicKey: () => A };
  let activeMnemonic = 'phrase A';
  let releaseSpendState = null;

  const h = new Function(
    'getSigner', 'getWollet', 'getMnemonic', 'getNetwork', 'getPolicyHex', 'withWollet',
    'broadcastOwnHex', 'syncFresh', 'walletTxList', 'ownUnconfirmed',
    'signAuthorization', 'planAuthorization', 'signPlannedAuthorization',
    'btc', 'lwk', 'ESPLORA', 'BASE', 'RECORDS_V2_HEIGHT', 'UNBOND_ANCHOR_DEPTH',
    'RATES', 'stakingFeeRate', 'stakingPolicyRate', 'statementRuleHeight', 'tipHeight',
    'anchorOf', 'explorerWords', 'stakeRecords', 'keyedStore', 'validKnownRecord',
    'STAKE_WORDS', 'REVIEW_GONE', 'REVIEW_MISMATCH', 'WALLET_LOCKED',
    'freshRates', 'fetchPools', 'probeGroups', 'migrateOldNotes', 'poolStepAllowed',
    'checkSigner', 'spendGuard', 'rememberSigner', 'reclaimAddress', 'stepWords',
    'forgetStakedSum', 'fetch', 'globalThis',
    src,
  )(
    () => activeSigner, () => null, () => activeMnemonic, () => ({}), () => 'policy', (f) => f(),
    async () => ({ txid: '0'.repeat(64) }), async () => {}, () => [], () => () => false,
    async () => ({}), async () => ({}), async () => ({}),
    { p2wpkh: (b) => ({ script: b }) }, {}, 'https://explorer.example/api', 'https://explorer.example', null, 2016,
    { read: true }, () => 2000, () => 100000000, () => null, async () => 50,
    async () => null, (m) => String(m),
    {
      explorerOrigin: SR.explorerOrigin,
      STEP_WAITS: SR.STEP_WAITS,
      stakingState: async () => {
        await new Promise((r) => { releaseSpendState = r; });
        return { row: 4, state: 'in-pool', record: { txid: REC_TX, vout: 0, signer: POOL, atoms: 100000n, confirmed: true } };
      },
      planLeave: () => ({ kind: 'leave', back: 99000n, fee: 1000n }),
      planMove: () => ({ kind: 'move', kept: 99000n, fee: 1000n }),
      waitingRecords: async () => [],
      findDelegation: async () => ({ txid: REC_TX, vout: 0, signer: POOL, atoms: 100000n, confirmed: true }),
      executeLeave: async () => ({ feeAtoms: 1000n, vsize: 180, signing: 'v1', outValue: '99000' }),
      sendLeave: async () => 'd7'.repeat(32),
    },
    keyedStore, validKnownRecord,
    STAKE_WORDS, REVIEW_GONE, REVIEW_MISMATCH, WALLET_LOCKED,
    async () => true, async () => null, async () => [[], []], async () => {}, () => true,
    (s) => s, async () => {}, async () => {}, () => 'tb1qreclaim', (e) => e,
    async () => {}, async () => ({ ok: true, status: 200 }),
    { localStorage: memStore() },
  );

  const pPrep = h.prepareSpendReview(null);
  while (!releaseSpendState) await new Promise((r) => setTimeout(r, 0));
  activeSigner = { stakerPublicKey: () => B };
  activeMnemonic = 'phrase B';
  h.dropAllReviews();
  releaseSpendState();
  const rv = await pPrep;
  assert.equal(h.recordReviews.get(rv.id).pub, A, 'review created during A->B switch remains pinned to wallet A');
  await assert.rejects(
    () => h.confirmRecordReview(rv.id, { kind: rv.kind, signer: rv.signer, record: rv.record, fee: rv.fee }),
    new RegExp(REVIEW_MISMATCH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    'confirming wallet A review under wallet B must throw REVIEW_MISMATCH',
  );
});

test('mid-flight lock during confirmStakeStep never touches localStorage key "null"', async () => {
  const fs = await import('node:fs');
  const { REVIEW_GONE, REVIEW_MISMATCH, WALLET_LOCKED } = await import('../src/stake-texts.js');
  const idleStake = await import('../vendor/idle-stake.js');
  const staking = fs.readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  const sliceFn = (name) => {
    const a = staking.indexOf(name);
    assert.ok(a >= 0, name);
    return staking.slice(a, staking.indexOf('\n}\n', a) + 3);
  };
  const dropLine = staking.match(/export function dropAllReviews\(\)[^\n]*/)[0].replace(/^export /, '');
  const askedStart = staking.indexOf('const askedOf = (ctx) => {');
  const askedSrc = staking.slice(askedStart, staking.indexOf('};', askedStart) + 2);

  const src = [
    'const hexOf = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");',
    'const stakesKey = (pub) => "ext.stakes." + pub;',
    'const recordReviews = new Map();',
    'const reviews = new Map();',
    'const REVIEW_MS = 10 * 60_000;',
    'let lastInForce = null;',
    'let walletGen = 0;',
    sliceFn('function currentStakerKey('),
    sliceFn('export function stakerScript(').replace(/^export /, ''),
    sliceFn('export function stakeCtx(').replace(/^export /, ''),
    sliceFn('function readStakes('),
    sliceFn('function takeReview('),
    dropLine,
    sliceFn('async function stakeStateOf('),
    sliceFn('export async function confirmStakeStep(').replace(/^export /, ''),
    sliceFn('export function setStakeFlag(').replace(/^export /, ''),
    askedSrc,
    sliceFn('export function answerIdle(').replace(/^export /, ''),
    'return { dropAllReviews, confirmStakeStep, reviews };',
  ].join('\n');

  const STAKE_TX = 'b5'.repeat(32);
  const UNBOND_TX = 'c6'.repeat(32);
  const touchedKeys = [];
  const backing = new Map([
    [`ext.stakes.${A}`, JSON.stringify([{ txid: STAKE_TX, csv: 43200, atoms: '5000000000' }])],
    ['null', JSON.stringify([{ txid: STAKE_TX, csv: 43200, atoms: '9999999999' }])],
  ]);
  const spyStore = {
    getItem: (k) => { touchedKeys.push({ op: 'get', k }); return backing.has(String(k)) ? backing.get(String(k)) : null; },
    setItem: (k, v) => { touchedKeys.push({ op: 'set', k }); backing.set(String(k), String(v)); },
    removeItem: (k) => { touchedKeys.push({ op: 'rm', k }); backing.delete(String(k)); },
  };

  let activeSigner = { stakerPublicKey: () => A };
  let activeMnemonic = 'phrase A';

  const h = new Function(
    'getSigner', 'getWollet', 'getMnemonic', 'getNetwork', 'getPolicyHex', 'withWollet',
    'broadcastOwnHex', 'syncFresh', 'walletTxList', 'ownUnconfirmed',
    'signAuthorization', 'planAuthorization', 'signPlannedAuthorization',
    'btc', 'lwk', 'ESPLORA', 'BASE', 'RECORDS_V2_HEIGHT', 'UNBOND_ANCHOR_DEPTH',
    'RATES', 'stakingFeeRate', 'stakingPolicyRate', 'statementRuleHeight', 'tipHeight',
    'anchorOf', 'explorerWords', 'stakeRecords', 'idleStake', 'keyedStore', 'validKnownRecord',
    'REVIEW_GONE', 'REVIEW_MISMATCH', 'WALLET_LOCKED',
    'freshRates', 'plainRefusal', 'forgetStakedSum', 'fetch', 'globalThis',
    src,
  )(
    () => activeSigner, () => null, () => activeMnemonic, () => ({}), () => 'policy', (f) => f(),
    async () => ({ txid: UNBOND_TX }), async () => {}, () => [], () => () => false,
    async () => ({}), async () => ({}), async () => ({}),
    { p2wpkh: (b) => ({ script: b }) }, {}, 'https://explorer.example/api', 'https://explorer.example', null, 2016,
    { read: true }, () => 2000, () => 100000000, () => null, async () => 50,
    async () => null, (m) => String(m),
    {
      explorerOrigin: SR.explorerOrigin,
      chainTip: async () => 100,
      stakeState: async () => ({ state: 'unbondable', stake: { txid: STAKE_TX, vout: 0, value: '5000000000' } }),
      executeUnbond: async () => {
        activeSigner = null;
        activeMnemonic = null;
        h.dropAllReviews();
        return { txid: UNBOND_TX, rawHex: '00', feeAtoms: 540n, vsize: 180, signing: 'v1' };
      },
      broadcastStep: SR.broadcastStep,
    },
    idleStake, keyedStore, validKnownRecord,
    REVIEW_GONE, REVIEW_MISMATCH, WALLET_LOCKED,
    async () => true, (e) => e, async () => {}, async () => ({ ok: true, status: 200 }),
    { localStorage: spyStore },
  );

  const stepShown = { kind: 'unbond', txid: STAKE_TX, fee: '540' };
  h.reviews.set('step-1', { kind: 'unbond', txid: STAKE_TX, plan: {}, shown: stepShown, pub: A, at: Date.now() });
  const res = await h.confirmStakeStep('step-1', stepShown, { txids: [STAKE_TX], answer: 'take-back', withdraw: [STAKE_TX] });
  assert.equal(res.txid, UNBOND_TX);
  assert.equal(
    touchedKeys.some((t) => t.k == null || String(t.k) === 'null' || String(t.k).endsWith('.null')),
    false,
    `locked confirmStakeStep must never touch key "null": ${JSON.stringify(touchedKeys)}`,
  );
  const savedA = JSON.parse(backing.get(`ext.stakes.${A}`));
  assert.equal(savedA[0].unbond.txid, UNBOND_TX, 'broadcastStep still updates wallet A\'s pinned stakesKey');
});

test('walletGen blocks A->B->A session switches from repopulating lastInForce or consuming A\'s one-time notices', async () => {
  const fs = await import('node:fs');
  const staking = fs.readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  const sliceFn = (name) => {
    const a = staking.indexOf(name);
    assert.ok(a >= 0, name);
    return staking.slice(a, staking.indexOf('\n}\n', a) + 3);
  };
  const dropLine = staking.match(/export function dropAllReviews\(\)[^\n]*/)[0].replace(/^export /, '');

  const src = [
    'const hexOf = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");',
    'const stakesKey = (pub) => "ext.stakes." + pub;',
    'const recordReviews = new Map();',
    'const reviews = new Map();',
    'let lastInForce = null;',
    'let walletGen = 0;',
    sliceFn('function currentStakerKey('),
    sliceFn('export function stakerScript(').replace(/^export /, ''),
    sliceFn('export function stakeCtx(').replace(/^export /, ''),
    sliceFn('export async function findDelegation(').replace(/^export /, ''),
    sliceFn('export async function stakingStateNow(').replace(/^export /, ''),
    dropLine,
    'return { findDelegation, stakingStateNow, dropAllReviews, getLast: () => lastInForce };',
  ].join('\n');

  const txA = 'e1'.repeat(32);
  let activeSigner = { stakerPublicKey: () => A };
  let releaseFind = null;
  let releaseState = null;
  let takeNoticeCalls = 0;
  let takeWithdrawnCalls = 0;

  const h = new Function(
    'getSigner', 'getWollet', 'getMnemonic', 'getNetwork', 'getPolicyHex', 'withWollet',
    'broadcastOwnHex', 'syncFresh', 'walletTxList', 'ownUnconfirmed',
    'signAuthorization', 'planAuthorization', 'signPlannedAuthorization',
    'btc', 'lwk', 'ESPLORA', 'BASE', 'RECORDS_V2_HEIGHT', 'UNBOND_ANCHOR_DEPTH',
    'RATES', 'stakingFeeRate', 'stakingPolicyRate', 'statementRuleHeight', 'tipHeight',
    'anchorOf', 'explorerWords', 'stakeRecords', 'keyedStore', 'validKnownRecord',
    'supported', 'probeGroups', 'fetchPools', 'claimLegacyNotice', 'migrateOldNotes',
    'fetch', 'globalThis',
    src,
  )(
    () => activeSigner, () => null, () => null, () => ({}), () => 'policy', (f) => f(),
    async () => ({ txid: '0'.repeat(64) }), async () => {}, () => [], () => () => false,
    async () => ({}), async () => ({}), async () => ({}),
    { p2wpkh: (b) => ({ script: b }) }, {}, 'https://explorer.example/api', 'https://explorer.example', null, 2016,
    { read: true }, () => 2000, () => 100000000, () => null, async () => 50,
    async () => null, (m) => String(m),
    {
      explorerOrigin: SR.explorerOrigin,
      findDelegation: async () => {
        await new Promise((r) => { releaseFind = r; });
        return { txid: txA, vout: 0, signer: B, atoms: 1000n, confirmed: true };
      },
      stakingState: async () => {
        await new Promise((r) => { releaseState = r; });
        return {
          state: 'in-pool', row: 4,
          record: { txid: txA, vout: 0, signer: B, atoms: 2000n, confirmed: true },
          waiting: null, family: null, answer: null, tip: 10,
        };
      },
      takeNotice: () => { takeNoticeCalls++; return [{ kind: 'used', txid: txA }]; },
      takeWithdrawn: () => { takeWithdrawnCalls++; return [txA]; },
    },
    keyedStore, validKnownRecord,
    () => true, async () => [[], []], async () => null, () => {}, async () => {},
    async () => ({ ok: true, status: 200 }),
    { localStorage: memStore() },
  );

  // A -> B -> A during findDelegation does NOT repopulate lastInForce.
  const pFind = h.findDelegation(null);
  while (!releaseFind) await new Promise((r) => setTimeout(r, 0));
  activeSigner = { stakerPublicKey: () => B };
  h.dropAllReviews();
  activeSigner = { stakerPublicKey: () => A };
  h.dropAllReviews();
  releaseFind();
  await pFind;
  assert.equal(h.getLast(), null, 'A->B->A findDelegation must not repopulate lastInForce');

  // A -> B -> A during stakingStateNow({ notices: true }) does NOT repopulate lastInForce or consume notices.
  const pState = h.stakingStateNow(null, { notices: true });
  while (!releaseState) await new Promise((r) => setTimeout(r, 0));
  activeSigner = { stakerPublicKey: () => B };
  h.dropAllReviews();
  activeSigner = { stakerPublicKey: () => A };
  h.dropAllReviews();
  releaseState();
  const stateRes = await pState;
  assert.equal(h.getLast(), null, 'A->B->A stakingStateNow must not repopulate lastInForce');
  assert.equal(takeNoticeCalls, 0, 'A->B->A stakingStateNow must not consume A\'s one-time notices');
  assert.equal(takeWithdrawnCalls, 0, 'A->B->A stakingStateNow must not consume A\'s withdrawn notices');
  assert.deepEqual(stateRes.notices, []);
  assert.deepEqual(stateRes.withdrawn, []);
});

test('stakedSum switched from A to B mid-flight does not store B\'s delegation under ext.staked[A]', async () => {
  const fs = await import('node:fs');
  const staking = fs.readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  const sliceFn = (name) => {
    const a = staking.indexOf(name);
    assert.ok(a >= 0, name);
    return staking.slice(a, staking.indexOf('\n}\n', a) + 3);
  };
  const dropLine = staking.match(/export function dropAllReviews\(\)[^\n]*/)[0].replace(/^export /, '');

  const src = [
    'const STAKED_KEY = "ext.staked";',
    'const KEPT_READING_MS = 10 * 60_000;',
    'function keptReading(last) { return last && last.at && Date.now() - last.at <= KEPT_READING_MS ? last : null; }',
    'const recordReviews = new Map();',
    'const reviews = new Map();',
    'let lastInForce = null;',
    'let walletGen = 0;',
    sliceFn('function currentStakerKey('),
    dropLine,
    sliceFn('export async function stakedSum(').replace(/^export /, ''),
    'return { dropAllReviews, stakedSum };',
  ].join('\n');

  let activeSigner = { stakerPublicKey: () => A };
  const lastA = { at: Date.now() - 600_000, atoms: '100', stakes: '100', delegation: '0', waiting: '0' };
  const extStaked = { [A]: lastA };
  let stSetCalls = 0;

  const h = new Function(
    'getSigner', 'stGet', 'stSet', 'listStakes', 'stakingStateNow',
    src,
  )(
    () => activeSigner,
    async (_area, key) => (key === 'ext.staked' ? { ...extStaked } : undefined),
    async (_area, key, val) => { stSetCalls++; if (key === 'ext.staked') Object.assign(extStaked, val); },
    async () => {
      activeSigner = { stakerPublicKey: () => B };
      h.dropAllReviews();
      return { supported: true, stakes: [{ held: '100' }], tip: 10, counting: '100' };
    },
    async () => ({
      state: 'in-pool', row: 4,
      record: { txid: 'f9'.repeat(32), vout: 0, signer: A, atoms: '999000', confirmed: true },
      waiting: null, family: null, answer: null, tip: 10,
    }),
  );

  const sumRes = await h.stakedSum({ maxAgeMs: 1000, board: null });
  assert.deepEqual(sumRes, lastA, 'mid-flight wallet switch returns prior reading without mixing wallets');
  assert.equal(stSetCalls, 0, 'stakedSum must not write ext.staked after wallet switch');
  assert.deepEqual(extStaked[A], lastA, 'ext.staked[A] must never store B\'s delegation');
});

test('background stakingOverview captures stakerKey before awaiting stakingStateNow', async () => {
  const fs = await import('node:fs');
  const bg = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const ovStart = bg.indexOf("'stakingOverview': async () => {");
  assert.ok(ovStart >= 0, 'stakingOverview handler present');
  const ovEnd = bg.indexOf('\n  },', ovStart) + 4;
  const ovBody = bg.slice(ovStart, ovEnd).replace("'stakingOverview': ", 'return ').replace(/,\s*$/, '');

  const txA = 'e1'.repeat(32);
  let bgSigner = { stakerPublicKey: () => A };
  let keptCalled = 0;
  const stakingOverview = new Function('engine', 'staking', ovBody)(
    { ensureOpen: async () => true, getSigner: () => bgSigner },
    {
      WALLET_LOCKED_READ: 'locked',
      supported: () => true,
      fetchPools: async () => ({ pools: [] }),
      freshRates: async () => true,
      stakingStateNow: async () => {
        bgSigner = { stakerPublicKey: () => B };
        return { state: 'unknown', row: 1, record: null, notices: [{ kind: 'used', txid: txA }], withdrawn: [] };
      },
      keptReadingNow: async () => { keptCalled++; return { at: 123 }; },
      warnings: () => [],
      ratesState: () => ({ read: true, failed: false }),
    },
  );
  const ov = await stakingOverview();
  assert.equal(ov.stakerKey, A, 'stakingOverview returns wallet A\'s key even if wallet switches to B mid-flight');
  assert.equal(keptCalled, 0, 'stakingOverview does not fetch wallet B\'s keptReadingNow for wallet A\'s overview');
});

test('prepareJoinReview forwards families to planJoin so two live join families reject with STAKE_WORDS.joinFamiliesApart', async () => {
  const fs = await import('node:fs');
  const { STAKE_WORDS } = await import('../vendor/stake-words.js');
  const staking = fs.readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  const sliceFn = (name) => {
    const a = staking.indexOf(name);
    assert.ok(a >= 0, name);
    return staking.slice(a, staking.indexOf('\n}\n', a) + 3);
  };
  const prepSrc = sliceFn('export async function prepareJoinReview(').replace(/^export /, '');

  const POOL1 = '03' + '22'.repeat(32);
  const POOL2 = '02' + '33'.repeat(32);
  const fam1 = {
    id: '11'.repeat(32), row: 9, signer: POOL1, txids: ['11'.repeat(32)],
    source: { coin: { txid: '21'.repeat(32), vout: 0, atoms: 100000n } },
  };
  const fam2 = {
    id: '12'.repeat(32), row: 9, signer: POOL2, txids: ['12'.repeat(32)],
    source: { coin: { txid: '22'.repeat(32), vout: 0, atoms: 100000n } },
  };

  let authCalls = [];
  let authShouldFail = true;
  const recordReviews = new Map();
  const prepareJoinReview = new Function(
    'requireSupport', 'freshRates', 'stakeCtx', 'checkSigner', 'probeGroups', 'fetchPools',
    'migrateOldNotes', 'stakeRecords', 'STAKE_WORDS', 'poolStepAllowed', 'rememberSigner',
    'syncFresh', 'joinCoins', 'getPolicyHex', 'fmtAtoms', 'newReviewId', 'recordReviews',
    `${prepSrc}\nreturn prepareJoinReview;`,
  )(
    () => {},
    async () => true,
    () => ({
      stakerPublicKey: () => A,
      ratesRead: true,
      feeRate: 2000,
      policyRate: 100_000_000,
      planAuthorization: async (_controller, _atoms, opts) => {
        authCalls.push(opts);
        if (authShouldFail) throw new Error('cannot spend both families together');
        return { atoms: 100000n, fee: 500n, inputs: opts.must };
      },
    }),
    (s) => s,
    async () => [[], []],
    async () => null,
    async () => {},
    {
      ...SR,
      stakingState: async () => ({
        state: 'rejoin', row: 9, record: null, waiting: null,
        family: fam1, families: [fam1, fam2],
      }),
    },
    STAKE_WORDS,
    () => true,
    async () => {},
    async () => {},
    () => [],
    () => 'policy',
    (a) => String(a),
    () => 'rv-join-1',
    recordReviews,
  );

  // Two live join families whose coins cannot be combined reject with STAKE_WORDS.joinFamiliesApart.
  await assert.rejects(
    () => prepareJoinReview(POOL1),
    (e) => e.message === STAKE_WORDS.joinFamiliesApart && e.code === 'families-apart',
    'prepareJoinReview must forward families so planJoin rejects with joinFamiliesApart',
  );
  assert.equal(authCalls.length, 1, 'planJoin attempted a combined payment spending both families');
  assert.deepEqual(authCalls[0].must, [
    { txid: '21'.repeat(32), vout: 0 },
    { txid: '22'.repeat(32), vout: 0 },
  ]);

  // When both families' coins can be combined, prepareJoinReview succeeds and includes both coins.
  authCalls = [];
  authShouldFail = false;
  const rv = await prepareJoinReview(POOL1);
  assert.equal(rv.again, true);
  assert.equal(rv.coin, `${'21'.repeat(32)}:0,${'22'.repeat(32)}:0`);
});
