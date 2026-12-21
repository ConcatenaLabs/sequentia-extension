// Lightning swap reliability: the failure reason survives (#155), a refused request for room
// stops before anything is paid (#157), and the cached summary is not wiped by a node that
// did not answer (#158).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { swapFailure, withReason, boundKeepingTail, ERROR_MAX, REASON_MAX } from '../src/swap-reason.js';
import { ensureRoom, largestRoom, refusalText, usableChannel } from '../src/inbound-room.js';
import { mergeSummary, unansweredNodes, refresh, readCache, clearCache, KEY, cacheKey } from '../src/ln-sum-cache.js';

const src = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

// ---- #155 ----
const trace = Array.from({ length: 40 }, (_, i) => `taking pure-LN offer ${'ab'.repeat(8)} step ${i} of the settlement`).join('\n');
const CAUSE = 'maker refused: no direct channel with >= 200000 msat spendable';

test('#155: the reason is the end of the service detail, whole, apart from the trace', () => {
  const e = Object.assign(new Error('swap did not settle — taking pure-LN offer ab'), { body: { error: 'swap did not settle', detail: trace + '\n' + CAUSE } });
  const f = swapFailure(e);
  assert.equal(f.reason, CAUSE);
  assert.ok(f.error.endsWith(CAUSE), f.error);
  assert.ok(f.error.length <= ERROR_MAX);
  assert.ok(f.trace && f.trace.includes('taking pure-LN offer') && !f.trace.includes(CAUSE));
});

test('#155: a long reason is bounded from its start, never cut mid-word at its end', () => {
  const long = 'the settlement stopped because ' + 'channel capacity was short '.repeat(60) + 'and the final cause is HTLC_TIMEOUT_AT_MAKER';
  const f = swapFailure(Object.assign(new Error('x'), { body: { detail: trace + '\n' + long } }));
  assert.ok(f.reason.length <= REASON_MAX);
  assert.ok(f.reason.endsWith('final cause is HTLC_TIMEOUT_AT_MAKER'));
  assert.ok(f.error.endsWith('HTLC_TIMEOUT_AT_MAKER'));
});

test('#155: without a detail body a long message keeps its tail', () => {
  const msg = 'swap did not settle — ' + 'taking pure-LN offer step '.repeat(80) + 'then the cause: ' + CAUSE;
  const f = swapFailure(new Error(msg));
  assert.ok(f.error.length <= ERROR_MAX);
  assert.ok(f.error.endsWith(CAUSE));
  assert.ok(f.reason.endsWith(CAUSE));
  assert.equal(boundKeepingTail('short text'), 'short text');
});

test('#155: a stored record from before carries its reason when read', () => {
  const rec = { done: true, ok: false, error: 'swap did not settle — ' + 'trace '.repeat(200) + CAUSE };
  const r = withReason(rec);
  assert.ok(r.error.endsWith(CAUSE) && r.reason.endsWith(CAUSE));
  assert.equal(withReason({ done: true, ok: false, error: 'e', reason: 'r' }).reason, 'r');
  assert.deepEqual(withReason({ done: false }), { done: false });
});

test('#155: the offscreen page and dexJobResult use it', () => {
  assert.match(src('offscreen.js'), /\.\.\.swapFailure\(e\), marks/);
  assert.match(src('src/dex.js'), /withReason\(o\[key\]\)/);
});

// ---- #157 ----
const NODE = 'seq:' + 'aa'.repeat(32) + ':pub';
const KIND = 'aa'.repeat(32);
const ch = (over) => ({ node_key: NODE, asset: KIND, state: 'CHANNELD_NORMAL', receivable_units: 0, ...over });
const refused = () => Promise.reject(new Error('fundchannel: Could not afford 172968839sat using all 2 available UTXOs: 162992508sat short'));

test('#157: a refused request with no room stops, naming the reason', async () => {
  let paid = false;
  await assert.rejects(
    ensureRoom({ request: refused, channels: async () => [ch({ receivable_units: 50 })], kind: KIND, ticker: 'GOLD', nodeKey: NODE, atoms: '1000' }).then(() => { paid = true; }),
    (e) => e.inboundRefused && /GOLD/.test(e.message) && /162992508 GOLD short/.test(e.message) && /receiving operation was stopped/.test(e.message) && !/WIRE_/.test(e.message));
  assert.equal(paid, false);
});

test('#157: room is one channel: several small ones do not add up', async () => {
  const chans = [ch({ receivable_units: 600 }), ch({ receivable_units: 600 })];
  await assert.rejects(ensureRoom({ request: refused, channels: async () => chans, kind: KIND, ticker: 'GOLD', nodeKey: NODE, atoms: '1000' }), /room for it/);
});

test('#157: a refusal proceeds when an existing channel already has the room', async () => {
  const r = await ensureRoom({ request: refused, channels: async () => [ch({ receivable_units: 5000 })], kind: KIND, ticker: 'GOLD', nodeKey: NODE, atoms: '1000' });
  assert.deepEqual(r, { requested: false, existing: 5000 });
});

test('#157: a granted request proceeds; room on another node, kind or a closing channel is not room', async () => {
  assert.equal((await ensureRoom({ request: async () => ({ ok: true }), channels: async () => { throw new Error('unused'); }, kind: KIND, ticker: 'GOLD', nodeKey: NODE, atoms: '1' })).requested, true);
  const chans = [ch({ node_key: 'other', receivable_units: 9999 }), ch({ asset: 'bb'.repeat(32), asset_label: 'OIL', receivable_units: 9999 }), ch({ state: 'CHANNELD_SHUTTING_DOWN'.replace('CHANNELD_', 'ONCHAIN_'), receivable_units: 9999 })];
  assert.equal(largestRoom(chans, { kind: KIND, ticker: 'GOLD', nodeKey: NODE }), 0);
  assert.equal(largestRoom([{ node_key: NODE, asset_label: 'BTC', state: 'CHANNELD_NORMAL', receivable_units: 7 }], { kind: 'BTC', nodeKey: NODE }), 7);
});

test('#157: a failed status read counts as no room; any other refusal is shown by its end', async () => {
  await assert.rejects(ensureRoom({ request: () => Promise.reject(new Error('x'.repeat(500) + ' liquidity pool empty')), channels: async () => { throw new Error('down'); }, kind: 'BTC', ticker: 'BTC', nodeKey: NODE, atoms: '10' }), /liquidity pool empty/);
  assert.match(refusalText(new Error(''), { ticker: 'BTC', atoms: 5 }), /could not open a channel/);
});

test('#157: nothing swallows the refusal in the offscreen swap or the invoice', () => {
  for (const f of ['offscreen.js', 'src/ln.js']) {
    const s = src(f);
    assert.doesNotMatch(s, /seqlnChannelInbound\([^\n]*\)[^\n]*catch \{\}/, f);
    assert.match(s, /ensureRoom\(\{/, f);
  }
  const o = src('offscreen.js');
  assert.ok(o.indexOf('ensureRoom({') < o.indexOf('Settling over Lightning'));
  const l = src('src/ln.js');
  assert.ok(l.indexOf('ensureRoom({') < l.indexOf('seqlnNodeReceive({'));
});

// ---- #158 ----
const A = 'node-a', B = 'node-b';
const prev = { deployed: true, perKind: {
  BTC: { units: '500', channels: 1, nodes: { [A]: { units: '500', channels: 1 } } },
  [KIND]: { units: '900', channels: 2, nodes: { [B]: { units: '900', channels: 2 } } },
} };

test('#158: an unanswered node keeps its last known share; an answering one is updated', () => {
  const next = { deployed: true, perKind: { BTC: { units: '700', channels: 1, nodes: { [A]: { units: '700', channels: 1 } } } }, unanswered: [B] };
  const m = mergeSummary(prev, next);
  assert.equal(m.perKind.BTC.units, '700');
  assert.deepEqual(m.perKind[KIND], { units: '900', channels: 2, nodes: { [B]: { units: '900', channels: 2 } } });
  assert.deepEqual(m.stale, [B]);
});

test('#158: a node that answered with nothing is an honest zero', () => {
  const m = mergeSummary(prev, { deployed: true, perKind: {}, unanswered: [] });
  assert.deepEqual(m.perKind, {});
  const part = mergeSummary(prev, { deployed: true, perKind: { BTC: { units: '0', channels: 1, nodes: { [A]: { units: '0', channels: 1 } } } }, unanswered: [B] });
  assert.equal(part.perKind.BTC.units, '0');
  assert.equal(part.perKind[KIND].units, '900');
});

test('#158: a node sharing a kind keeps its share beside the answering one', () => {
  const p = { deployed: true, perKind: { BTC: { units: '30', channels: 2, nodes: { [A]: { units: '10', channels: 1 }, [B]: { units: '20', channels: 1 } } } } };
  const m = mergeSummary(p, { deployed: true, perKind: { BTC: { units: '11', channels: 1, nodes: { [A]: { units: '11', channels: 1 } } } }, unanswered: [B] });
  assert.deepEqual(m.perKind.BTC, { units: '31', channels: 2, nodes: { [A]: { units: '11', channels: 1 }, [B]: { units: '20', channels: 1 } } });
});

test('#158: an unreachable service leaves the cache as it was; not deployed clears it', () => {
  assert.equal(mergeSummary(prev, { deployed: true, perKind: {}, unreachable: true }), prev);
  assert.deepEqual(mergeSummary(prev, { deployed: false, perKind: {} }), { deployed: false, perKind: {} });
});

test('#158: the status marks which nodes did not answer', () => {
  assert.deepEqual(unansweredNodes({ provisioned_nodes: [{ key: 'A', status: 'reconnecting' }, { key: 'B' }, { key: 'C', ok: false }], unreachable_nodes: ['D'] }).sort(), ['a', 'c', 'd']);
  assert.deepEqual(unansweredNodes({ channels: [] }), []);
});

function fakeIo() {
  const store = new Map();
  return { store, get: async (k) => store.get(k), set: async (k, v) => { store.set(k, v); }, del: async (k) => { store.delete(k); } };
}

test('#158: refresh merges into the cache and binds it to the wallet', async () => {
  const io = fakeIo();
  io.store.set(cacheKey('w1'), { v: prev, at: 1, tag: 'w1' });
  const v = await refresh({ io, tagNow: async () => 'w1', now: () => 99,
    summarize: async () => ({ deployed: true, perKind: {}, unanswered: [A, B] }) });
  assert.equal(v.perKind.BTC.units, '500');
  assert.deepEqual(io.store.get(cacheKey('w1')), { v, at: 99, tag: 'w1' });
});

test('#158: another wallet\'s cache is not read, and a read that outlives its wallet writes nothing', async () => {
  const io = fakeIo();
  io.store.set(cacheKey('w1'), { v: prev, at: 1, tag: 'w1' });
  assert.equal(await readCache(io.get, 'w2'), null);
  let tag = 'w2';
  await refresh({ io, tagNow: async () => tag, summarize: async () => { tag = 'w3'; return { deployed: true, perKind: {}, unanswered: [] }; } });
  assert.deepEqual(io.store.get(cacheKey('w1')).v, prev);   // untouched
  await clearCache(io.del);
  assert.deepEqual(io.store.get(cacheKey('w1')).v, prev);
});

test('#158: the cache is cleared on lock and removal, and refreshed when a swap settles', () => {
  const b = src('background.js');
  // Only the stop of the background trade follow (#94), the reset of the enclave identity, and their comments, may come first.
  assert.match(b, /async function doLock\(\) \{\n(?:  (?:\/\/[^\n]*|bgTrades\.stop\('lock'\);|openamp\.resetOpenamp\(\);)\n)*  lnCache\.invalidate[^\n]*\n  await vaultLock\(\);\n  lnCache\.invalidate/);
  assert.match(b, /await vaultDestroy\(password\);\n    await lnCache\.wipe/);
  assert.match(b, /oln-done'\) \{[^\n]*refreshLnAfterSwap\(msg\.job\)\.catch/);
  assert.match(b, /if \(!rec \|\| !rec\.done \|\| !rec\.ok\) return;/);
});

// ---- review fixes ----
test('#157: a warm node is still checked for room; it skips only the request, on a live channel with the room', async () => {
  const o = src('offscreen.js');
  assert.doesNotMatch(o, /if \(!hotRecv\) \{\n\s+progress\(job, 'Ensuring inbound/);
  assert.match(o, /checkFirst: true/);
  let asked = 0;
  const request = async () => { asked++; return { ok: true }; };
  const a = { request, kind: KIND, ticker: 'GOLD', nodeKey: NODE, checkFirst: true };
  // the first swap used the room up: the next one needs more than remains, so it asks
  await ensureRoom({ ...a, channels: async () => [ch({ receivable_units: 300 })], atoms: '1000' });
  assert.equal(asked, 1);
  // room remains in one channel: no request
  assert.deepEqual(await ensureRoom({ ...a, channels: async () => [ch({ receivable_units: 5000 })], atoms: '1000' }), { requested: false, existing: 5000 });
  assert.equal(asked, 1);
  // not enough and refused: stops
  await assert.rejects(ensureRoom({ ...a, request: refused, channels: async () => [ch({ receivable_units: 300 })], atoms: '1000' }), /room for it/);
  // an unreadable status asks too
  await ensureRoom({ ...a, channels: async () => { throw new Error('down'); }, atoms: '1' });
  assert.equal(asked, 2);
});

test('#157: only a CHANNELD_NORMAL channel with a live owner can receive', () => {
  const room = (o) => largestRoom([ch({ receivable_units: 9999, ...o })], { kind: KIND, ticker: 'GOLD', nodeKey: NODE });
  assert.equal(room({ state: 'CHANNELD_NORMAL', owner: 'channeld' }), 9999);
  assert.equal(room({ state: 'CHANNELD_NORMAL' }), 9999);   // a service that does not report an owner
  assert.equal(room({ state: 'CHANNELD_AWAITING_LOCKIN', owner: 'channeld' }), 0);
  assert.equal(room({ state: 'CHANNELD_SHUTTING_DOWN', owner: 'channeld' }), 0);
  assert.equal(room({ state: 'CHANNELD_NORMAL', owner: null }), 0);
  assert.equal(room({ state: 'CHANNELD_NORMAL', owner: '' }), 0);
  assert.equal(usableChannel(null), false);
});

test('#158: a node the service omitted did not answer; one it listed with no channels did', () => {
  // the service leaves a node it could not read out of provisioned_nodes
  assert.deepEqual(unansweredNodes({ provisioned_nodes: [{ key: 'seq:a', channels: 0 }], channels: [] }, ['seq:a', 'SEQ:B']), ['seq:b']);
  assert.deepEqual(unansweredNodes({ provisioned_nodes: [{ key: 'seq:a', channels: 0 }] }, ['seq:a']), []);
  assert.deepEqual(unansweredNodes({ provisioned_nodes: [{ key: 'seq:a', running: false }, { key: 'seq:b', synced: false }] }, ['seq:a', 'seq:b']).sort(), ['seq:a', 'seq:b']);
  const m = mergeSummary(prev, { deployed: true, perKind: {}, unanswered: unansweredNodes({ provisioned_nodes: [] }, [A, B]) });
  assert.equal(m.perKind.BTC.units, '500');
  assert.equal(m.perKind[KIND].units, '900');
  assert.match(src('src/ln.js'), /unansweredNodes\(lastStatus, lastRequested\)/);
});

test('#158: a read in flight when the wallet locks does not repopulate the cache', async () => {
  const io = fakeIo();
  io.store.set(cacheKey('w1'), { v: prev, at: 1, tag: 'w1' });
  let open = true, release;
  const gate = new Promise((r) => { release = r; });
  const p = refresh({ io, tagNow: async () => 'w1', isOpen: () => open, summarize: async () => { await gate; return { deployed: true, perKind: {}, unanswered: [] }; } });
  open = false; await clearCache(io.del);      // lock: the persisted tag still reads 'w1'
  release(); await p;
  assert.deepEqual(io.store.get(cacheKey('w1')).v, prev);
  // the epoch alone stops it too, even where isOpen cannot tell
  let rel2; const g2 = new Promise((r) => { rel2 = r; });
  const p2 = refresh({ io, tagNow: async () => 'w1', summarize: async () => { await g2; return { deployed: true, perKind: {}, unanswered: [] }; } });
  await clearCache(io.del); rel2(); await p2;
  assert.deepEqual(io.store.get(cacheKey('w1')).v, prev);
  const b = src('background.js');
  assert.match(b, /isOpen: lnWalletOpen/);
});

test('#158: an older, slower read cannot overwrite a newer one', async () => {
  const io = fakeIo();
  const fresh = (u) => ({ deployed: true, perKind: { BTC: { units: u, channels: 1, nodes: { [A]: { units: u, channels: 1 } } } }, unanswered: [] });
  let relOld; const gateOld = new Promise((r) => { relOld = r; });
  const old = refresh({ io, tagNow: async () => 'w1', summarize: async () => { await gateOld; return fresh('100'); } });   // before the swap
  const neu = await refresh({ io, tagNow: async () => 'w1', summarize: async () => fresh('900') });                          // after the swap
  assert.equal(neu.perKind.BTC.units, '900');
  relOld(); await old;
  assert.equal(io.store.get(cacheKey('w1')).v.perKind.BTC.units, '900');
});
