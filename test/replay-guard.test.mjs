// One-pass gone-spender and double-count replay guard (#257, matching
// sequentia-web-wallet#887 ee07c1d7af).
//
// Verifies:
//   - Beaten sends (confirmed or unconfirmed conflicting spenders) are never
//     re-applied over a coin another held transaction spends.
//   - Dropped sends without a conflicting spender stay in the ring until their
//     hour passes (a single explorer 404 is never proof a send cannot confirm,
//     and /tx/<id>/status is never used for existence).
//   - An unconfirmed conflicting spender that returns 404 at /tx/<id> (with
//     cache: 'no-store') after a no-update scan triggers one rebuildFromEmpty.
//   - Gone-spender edge invariant (a): two gone spenders are each read once and
//     both stay guarded without evicting each other.
//   - Gone-spender edge invariant (b): an unreadable replay does NOT prune the
//     gone-spender guard.
//   - Double-counted coins trigger one rebuildFromEmpty per distinct cause.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as ownTxs from '../vendor/own-txs.js';
const { reapplyUnseen, OWN_TX_MAX_AGE_MS } = ownTxs;

const revHex = (h) => h.match(/../g).reverse().join('');
const u64be = (n) => BigInt(n).toString(16).padStart(16, '0');
const ASSET = 'c8eccacf0953e1931cd31e434d8319101cc36e6c38b0e2104d8687552fae3e40';

// Build a minimal valid Elements tx spending `ins` (array of "txid64:vout") with one explicit output.
function makeRawTx(ins, value = 1000n, script = '0014' + '22'.repeat(20)) {
  let h = '02000000' + '00' + ins.length.toString(16).padStart(2, '0');
  for (const inp of ins) {
    const [txid, vout] = inp.split(':');
    const v = Number(vout);
    const vHex = Buffer.alloc(4);
    vHex.writeUInt32LE(v, 0);
    h += revHex(txid) + vHex.toString('hex') + '00' + 'ffffffff';
  }
  const spkLen = (script.length / 2).toString(16).padStart(2, '0');
  h += '01' + '01' + revHex(ASSET) + '01' + u64be(value) + '00' + spkLen + script + '00000000';
  return h;
}

const idOf = (tag) => tag.padEnd(64, '0');

function heldTx(id, spends = [], height = null) {
  return {
    txid: () => ({ toString: () => id }),
    height: () => height,
    inputs: () => spends.map((s) => {
      const [tid, v] = s.split(':');
      return { get: () => ({ outpoint: () => ({ txid: () => ({ toString: () => tid }), vout: () => Number(v) }) }) };
    }),
  };
}

function fakeWollet({ held = [], utxos = [], throwOnRead = false } = {}) {
  const applied = [];
  return {
    applied,
    held,
    utxosList: utxos,
    throwOnRead,
    transactions() {
      if (this.throwOnRead) throw new Error('wallet busy');
      return this.held;
    },
    utxos() {
      if (this.throwOnRead) throw new Error('wallet busy');
      return this.utxosList.map((u) => {
        const [tid, v] = u.split(':');
        return { outpoint: () => ({ txid: () => ({ toString: () => tid }), vout: () => Number(v) }) };
      });
    },
    applyTransaction(tx) {
      this.applied.push(tx.txid().toString());
    },
  };
}

test('beaten send: never re-applied when a confirmed or unconfirmed held tx spends the same coin', () => {
  const coin = `${idOf('c0')}:0`;
  const ownId = idOf('a1');
  const otherId = idOf('b1');
  const ownHex = makeRawTx([coin], 5000n);
  const toTx = (hex) => ({ txid: () => ({ toString: () => (hex === ownHex ? ownId : idOf('ff')) }) });

  // Unconfirmed conflicting spender held by the wallet.
  const wUnconf = fakeWollet({ held: [heldTx(otherId, [coin], null)] });
  const ring = [{ hex: ownHex, at: 1000 }];
  assert.deepEqual(reapplyUnseen(wUnconf, ring, toTx, 2000), []);
  assert.deepEqual(wUnconf.applied, []);

  // Confirmed conflicting spender held by the wallet.
  const wConf = fakeWollet({ held: [heldTx(otherId, [coin], 42)] });
  assert.deepEqual(reapplyUnseen(wConf, ring, toTx, 2000), []);
  assert.deepEqual(wConf.applied, []);

  // Once the conflicting spender leaves the wallet (e.g. after reorg/eviction), the send applies again.
  const wClean = fakeWollet({ held: [] });
  assert.deepEqual(reapplyUnseen(wClean, ring, toTx, 2000), [ownId]);
  assert.deepEqual(wClean.applied, [ownId]);
});

test('two conflicting own sends in the ring: newest wins and anything built on the older is left out', () => {
  assert.equal(typeof ownTxs.replayPlan, 'function', 'vendor/own-txs.js must export replayPlan');
  const coin = `${idOf('c1')}:0`;
  const oldId = idOf('a1');
  const childOfOld = idOf('a2');
  const newId = idOf('a3');
  const plan = ownTxs.replayPlan([], [
    { id: oldId, ins: [coin] },
    { id: childOfOld, ins: [`${oldId}:0`] },
    { id: newId, ins: [coin] },
  ]);
  assert.equal(plan[0].why, 'replay');
  assert.equal(plan[0].by, newId);
  assert.equal(plan[1].why, 'parent');
  assert.equal(plan[1].by, oldId);
  assert.equal(plan[2].apply, true);
});

test('dropped own send without conflicting spender stays applied for its hour and is not evicted by a 404', async () => {
  const coin = `${idOf('c2')}:0`;
  const ownId = idOf('a4');
  const ownHex = makeRawTx([coin], 5000n);
  const toTx = () => ({ txid: () => ({ toString: () => ownId }) });
  const t0 = Date.now();
  const ring = [{ hex: ownHex, at: t0 }];
  const w = fakeWollet({ held: [] });
  const asked = [];
  let reads = 0;

  const { createSyncGuard } = await import('../src/replay-guard.js');
  const guard = createSyncGuard({
    getWollet: () => w,
    ring,
    toTx,
    esploraUrl: 'https://esplora.test/api',
    fetchImpl: async (u) => { asked.push(u); return { status: 404 }; },
    rebuildFromEmpty: async () => { reads++; },
    warn: () => {},
  });

  // Even when explorer would 404 our own send, there is no conflicting spender so
  // the guard never queries or drops it before its hour passes.
  await guard.afterScan(false);
  assert.deepEqual(asked, []);
  assert.equal(reads, 0);
  assert.deepEqual(reapplyUnseen(w, ring, toTx, t0 + OWN_TX_MAX_AGE_MS - 1), [ownId]);

  // Once the hour passes, it drops out of the ring cleanly.
  assert.deepEqual(reapplyUnseen(w, ring, toTx, t0 + OWN_TX_MAX_AGE_MS), []);
  assert.equal(ring.length, 0);
});

test('gone spender: only unconfirmed spenders are asked at /tx/<id> with cache no-store, never /status', async () => {
  const coin1 = `${idOf('c1')}:0`;
  const coin2 = `${idOf('c2')}:0`;
  const coin3 = `${idOf('c3')}:0`;
  const s1 = idOf('a1'), s2 = idOf('a2'), s3 = idOf('a3');
  const x1 = idOf('b1'), x2 = idOf('b2'), x3 = idOf('b3');
  const h1 = makeRawTx([coin1]), h2 = makeRawTx([coin2]), h3 = makeRawTx([coin3]);
  const map = new Map([[h1, s1], [h2, s2], [h3, s3]]);
  const toTx = (h) => ({ txid: () => ({ toString: () => map.get(h) }) });
  const ring = [{ hex: h1, at: Date.now() }, { hex: h2, at: Date.now() }, { hex: h3, at: Date.now() }];

  // x1 unconfirmed (200), x2 unconfirmed (404), x3 confirmed at height 7 (must NOT be asked).
  let w = fakeWollet({
    held: [heldTx(x1, [coin1], null), heldTx(x2, [coin2], null), heldTx(x3, [coin3], 7)],
  });
  const calls = [];
  let reads = 0;
  const { createSyncGuard } = await import('../src/replay-guard.js');
  const guard = createSyncGuard({
    getWollet: () => w,
    ring,
    toTx,
    esploraUrl: 'https://esplora.test/api',
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      if (url.endsWith('/tx/' + x2)) return { status: 404 };
      return { status: 200 };
    },
    rebuildFromEmpty: async () => {
      reads++;
      // Rebuild clears x2 from the wallet, so s2 is no longer blocked.
      w = fakeWollet({ held: [heldTx(x1, [coin1], null), heldTx(x3, [coin3], 7)] });
    },
    warn: () => {},
  });

  await guard.afterScan(false);
  assert.equal(reads, 1);
  assert.deepEqual(calls.map((c) => c.url), [
    'https://esplora.test/api/tx/' + x1,
    'https://esplora.test/api/tx/' + x2,
  ]);
  for (const c of calls) {
    assert.equal(c.opts.cache, 'no-store');
    assert.ok(c.opts.signal instanceof AbortSignal, 'gone-spender fetch passes an AbortSignal timeout');
    assert.ok(!c.url.endsWith('/status'), 'never queries /tx/<id>/status');
  }
  // Because rebuild removed x2, nothing stays in _goneRead.
  assert.deepEqual(guard.goneRead(), []);
});

test('gone spender: non-404 answers (200, 500, 502, 429, network throw) do not trigger rebuild', async () => {
  const coin = `${idOf('c5')}:0`;
  const s1 = idOf('a5'), x1 = idOf('b5');
  const h1 = makeRawTx([coin]);
  const toTx = () => ({ txid: () => ({ toString: () => s1 }) });

  const { createSyncGuard } = await import('../src/replay-guard.js');
  for (const answer of [200, 500, 502, 429, 'throw']) {
    let reads = 0;
    const w = fakeWollet({ held: [heldTx(x1, [coin], null)] });
    const guard = createSyncGuard({
      getWollet: () => w,
      ring: [{ hex: h1, at: Date.now() }],
      toTx,
      esploraUrl: 'https://esplora.test/api',
      fetchImpl: async () => {
        if (answer === 'throw') throw new Error('network down');
        return { status: answer };
      },
      rebuildFromEmpty: async () => { reads++; },
      warn: () => {},
    });
    await guard.afterScan(false);
    assert.equal(reads, 0, `status ${answer} must not trigger rebuild`);
    assert.deepEqual(guard.goneRead(), []);
  }
});

test('gone-spender edge invariant (a): two gone spenders are each read once and stay guarded together', async () => {
  const coin1 = `${idOf('c6')}:0`;
  const coin2 = `${idOf('c7')}:0`;
  const s1 = idOf('a6'), s2 = idOf('a7');
  const x1 = idOf('b6'), x2 = idOf('b7');
  const h1 = makeRawTx([coin1]), h2 = makeRawTx([coin2]);
  const map = new Map([[h1, s1], [h2, s2]]);
  const toTx = (h) => ({ txid: () => ({ toString: () => map.get(h) }) });
  const ring = [{ hex: h1, at: Date.now() }, { hex: h2, at: Date.now() }];

  // Both x1 and x2 return 404 and both remain held after rebuildFromEmpty.
  const w = fakeWollet({ held: [heldTx(x1, [coin1], null), heldTx(x2, [coin2], null)] });
  const asked = [];
  let reads = 0;
  const { createSyncGuard } = await import('../src/replay-guard.js');
  const guard = createSyncGuard({
    getWollet: () => w,
    ring,
    toTx,
    esploraUrl: 'https://esplora.test/api',
    fetchImpl: async (url) => { asked.push(url.split('/').pop()); return { status: 404 }; },
    rebuildFromEmpty: async () => { reads++; },
    warn: () => {},
  });

  // Sync 1: checks x1 -> 404 -> rebuild #1 -> guards x1.
  await guard.afterScan(false);
  assert.equal(reads, 1);
  assert.deepEqual(asked, [x1]);
  assert.deepEqual(guard.goneRead(), [x1]);

  // Sync 2: skips x1, checks x2 -> 404 -> rebuild #2 -> guards BOTH x1 and x2.
  await guard.afterScan(false);
  assert.equal(reads, 2);
  assert.deepEqual(asked, [x1, x2]);
  assert.deepEqual(guard.goneRead().sort(), [x1, x2].sort());

  // Sync 3 & 4: skips BOTH x1 and x2 -> zero extra fetches, zero extra rebuilds.
  await guard.afterScan(false);
  await guard.afterScan(false);
  assert.equal(reads, 2);
  assert.deepEqual(asked, [x1, x2]);
  assert.deepEqual(guard.goneRead().sort(), [x1, x2].sort());
});

test('gone-spender edge invariant (b): an unreadable replay does NOT prune the gone-spender guard', async () => {
  const coin = `${idOf('c8')}:0`;
  const s1 = idOf('a8'), x1 = idOf('b8');
  const h1 = makeRawTx([coin]);
  const toTx = () => ({ txid: () => ({ toString: () => s1 }) });
  const ring = [{ hex: h1, at: Date.now() }];

  const w = fakeWollet({ held: [heldTx(x1, [coin], null)] });
  const asked = [];
  let reads = 0;
  const { createSyncGuard } = await import('../src/replay-guard.js');
  const guard = createSyncGuard({
    getWollet: () => w,
    ring,
    toTx,
    esploraUrl: 'https://esplora.test/api',
    fetchImpl: async (url) => { asked.push(url.split('/').pop()); return { status: 404 }; },
    rebuildFromEmpty: async () => { reads++; },
    warn: () => {},
  });

  // First sync: x1 returns 404 and survives rebuild -> guarded.
  await guard.afterScan(false);
  assert.equal(reads, 1);
  assert.deepEqual(guard.goneRead(), [x1]);

  // Next sync: wallet throws on transactions(), so replayView() is null (unreadable).
  // The gone-spender guard MUST NOT be pruned.
  w.throwOnRead = true;
  await guard.afterScan(false);
  assert.equal(reads, 1);
  assert.deepEqual(guard.goneRead(), [x1], 'unreadable replay preserved the guard');

  // Wallet becomes readable again with x1 still held: x1 is STILL guarded (no re-fetch, no re-read).
  w.throwOnRead = false;
  await guard.afterScan(false);
  assert.equal(reads, 1);
  assert.deepEqual(asked, [x1]);
  assert.deepEqual(guard.goneRead(), [x1]);
});

test('gone-spender guard: failed rebuild backs off and adds nothing; leaving candidate list drops guard', async () => {
  const coin = `${idOf('c9')}:0`;
  const s1 = idOf('a9'), x1 = idOf('b9');
  const h1 = makeRawTx([coin]);
  const toTx = () => ({ txid: () => ({ toString: () => s1 }) });
  const ring = [{ hex: h1, at: Date.now() }];
  let w = fakeWollet({ held: [heldTx(x1, [coin], null)] });
  let failNext = true;
  let reads = 0;
  let clock = 1_000_000;

  const { createSyncGuard, REBUILD_BACKOFF_BASE_MS, REBUILD_BACKOFF_MAX_MS } = await import('../src/replay-guard.js');
  const guard = createSyncGuard({
    getWollet: () => w,
    ring,
    toTx,
    esploraUrl: 'https://esplora.test/api',
    fetchImpl: async () => ({ status: 404 }),
    rebuildFromEmpty: async () => {
      reads++;
      if (failNext) throw new Error('network cut');
    },
    warn: () => {},
    now: () => clock,
  });

  // Failed rebuild must NOT guard x1 and must engage backoff (30 s).
  await guard.afterScan(false);
  assert.equal(reads, 1);
  assert.deepEqual(guard.goneRead(), []);
  assert.equal(guard.nextRebuildAt(), clock + REBUILD_BACKOFF_BASE_MS);

  // Immediate sync during backoff must NOT hammer rebuildFromEmpty.
  clock += REBUILD_BACKOFF_BASE_MS - 1;
  await guard.afterScan(false);
  assert.equal(reads, 1, 'skipped during backoff');

  // Second failure doubles backoff (60 s) and stays bounded by REBUILD_BACKOFF_MAX_MS.
  clock += 1;
  await guard.afterScan(false);
  assert.equal(reads, 2);
  assert.equal(guard.nextRebuildAt(), clock + Math.min(REBUILD_BACKOFF_MAX_MS, REBUILD_BACKOFF_BASE_MS * 2));

  // Once backoff elapses, next sync succeeds, clears backoff, and guards x1.
  clock = guard.nextRebuildAt();
  failNext = false;
  await guard.afterScan(false);
  assert.equal(reads, 3);
  assert.equal(guard.nextRebuildAt(), 0);
  assert.deepEqual(guard.goneRead(), [x1]);

  // Spender leaves held transactions -> dropped from guard.
  w = fakeWollet({ held: [] });
  await guard.afterScan(false);
  assert.deepEqual(guard.goneRead(), []);

  // Spender returns later -> read again immediately (no backoff active).
  w = fakeWollet({ held: [heldTx(x1, [coin], null)] });
  await guard.afterScan(false);
  assert.equal(reads, 4);
});

test('aborted rebuild (wallet switched/closed returning false) does not poison guards or trigger backoff', async () => {
  const coin = `${idOf('cb')}:0`;
  const s1 = idOf('ab'), x1 = idOf('bb');
  const h1 = makeRawTx([coin]);
  const toTx = () => ({ txid: () => ({ toString: () => s1 }) });
  const ring = [{ hex: h1, at: Date.now() }];
  const w = fakeWollet({ held: [heldTx(x1, [coin], null)], utxos: [coin] });
  let reads = 0;

  const { createSyncGuard } = await import('../src/replay-guard.js');
  const guard = createSyncGuard({
    getWollet: () => w,
    ring,
    toTx,
    esploraUrl: 'https://esplora.test/api',
    fetchImpl: async () => ({ status: 404 }),
    rebuildFromEmpty: async () => { reads++; return false; },
    warn: () => {},
  });

  await guard.afterScan(false);
  assert.equal(reads, 2); // gone-spender + double-count both attempted, both saw false
  assert.deepEqual(guard.goneRead(), []);
  assert.deepEqual(guard.rebuiltFor(), []);
  assert.equal(guard.nextRebuildAt(), 0);
});

test('double-count guard: reconciles once per cause and preserves guard on unreadable wallet', async () => {
  const coin = `${idOf('ca')}:0`;
  const x1 = idOf('ba');
  const w = fakeWollet({ held: [heldTx(x1, [coin], null)], utxos: [coin] });
  let reads = 0;
  const { createSyncGuard } = await import('../src/replay-guard.js');
  const guard = createSyncGuard({
    getWollet: () => w,
    ring: [],
    toTx: () => { throw new Error('unused'); },
    esploraUrl: 'https://esplora.test/api',
    fetchImpl: async () => ({ status: 200 }),
    rebuildFromEmpty: async () => { reads++; },
    warn: () => {},
  });

  // Coin is both spent by x1 and still in utxos() -> one rebuild, guarded for cause coin|x1.
  await guard.afterScan(true);
  assert.equal(reads, 1);
  assert.deepEqual(guard.rebuiltFor(), [`${coin}|${x1}`]);

  // Same cause on next sync -> no second rebuild.
  await guard.afterScan(true);
  assert.equal(reads, 1);

  // Unreadable wallet skips check without pruning _rebuiltFor.
  w.throwOnRead = true;
  await guard.afterScan(true);
  assert.equal(reads, 1);
  assert.deepEqual(guard.rebuiltFor(), [`${coin}|${x1}`]);
  w.throwOnRead = false;
  await guard.afterScan(true);
  assert.equal(reads, 1);
});

test('src/engine.js wires createSyncGuard into sync() and never queries /tx/<id>/status', () => {
  const stripComments = (s) => s.replace(/\/\/[^\n]*/g, '');
  const engineSrc = stripComments(readFileSync(new URL('../src/engine.js', import.meta.url), 'utf8'));
  const guardSrc = stripComments(readFileSync(new URL('../src/replay-guard.js', import.meta.url), 'utf8'));
  assert.match(engineSrc, /createSyncGuard\(/);
  assert.match(engineSrc, /_syncGuard\.afterScan\(/);
  assert.doesNotMatch(engineSrc, /\/status\b/);
  assert.doesNotMatch(guardSrc, /\/status\b/);
});
