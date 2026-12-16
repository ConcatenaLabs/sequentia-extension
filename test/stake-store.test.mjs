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

test('validKnownRecord accepts only a 64-hex txid and non-negative integer vout', () => {
  const txid = 'a'.repeat(64);
  assert.deepEqual(validKnownRecord({ txid, vout: 0 }), { txid, vout: 0 });
  assert.deepEqual(validKnownRecord({ txid, vout: 3, pub: A }), { txid, vout: 3 });
  assert.deepEqual(validKnownRecord({ txid, vout: '2' }), { txid, vout: 2 });
  for (const bad of [
    null, undefined, 'x', {},
    { txid: 'A'.repeat(64), vout: 0 },
    { txid: 'a'.repeat(63), vout: 0 },
    { txid: 'z'.repeat(64), vout: 0 },
    { txid, vout: -1 },
    { txid, vout: 1.5 },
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
  const brokenCtx = broken.stakeCtx();
  assert.throws(() => brokenCtx.stakerPublicKey(), /signer internal bug/);
  await assert.rejects(() => SR.findDelegation(brokenCtx), /signer internal bug/);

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
