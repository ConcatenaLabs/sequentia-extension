import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { heldAtoms, lockWords } from '../src/stake-view.js';
import * as SR from '../vendor/stake-records.js';
import { STAKE_WORDS } from '../vendor/stake-words.js';
import { explorerScriptHash } from '../vendor/explorer-script-hash.js';
const { STAKE_CSVS, HEIGHT_CSV, TIME_CSV, isTimeCsv } = SR;

test('the stakes of both locks are looked for: the height lock and the time lock', () => {
  assert.deepEqual(STAKE_CSVS, [43200, (1 << 22) | 2532]);
  assert.equal(isTimeCsv(HEIGHT_CSV), false);
  assert.equal(isTimeCsv(TIME_CSV), true);
  assert.equal(lockWords(HEIGHT_CSV), 'a lock of about 30 days (43,200 blocks)');
  assert.equal(lockWords(TIME_CSV), 'a time lock of about 15 days');
});

test('a stake counts its bond, then its unbonding output, and nothing once claimed back', () => {
  const e = { txid: 'a', atoms: '5000000000' };
  assert.equal(heldAtoms(e, null), 5000000000n, 'not read yet: its bond');
  assert.equal(heldAtoms(e, { state: 'pending', stake: { value: '5000000000' } }), 5000000000n);
  assert.equal(heldAtoms(e, { state: 'bonded', stake: { value: '5000000000' } }), 5000000000n);
  assert.equal(heldAtoms(e, { state: 'unbondable', stake: { value: '5000000000' } }), 5000000000n);
  assert.equal(heldAtoms(e, { state: 'unbonding', stake: { value: '5000000000' }, unbonding: { value: '4999999460' } }), 4999999460n);
  assert.equal(heldAtoms(e, { state: 'claimable', stake: { value: '5000000000' }, unbonding: { value: '4999999460' } }), 4999999460n);
  for (const st of ['claiming', 'claimed', 'left', 'unknown']) assert.equal(heldAtoms(e, { state: st }), 0n, st);
});

test('leave review stays available and displays leaveWaitingUnchecked when waitingRecords fails or hits 50-unconfirmed saturation', async () => {
  const staking = readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  const popup = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
  const sliceFn = (src, name) => {
    const a = src.indexOf(name);
    assert.ok(a >= 0, name);
    return src.slice(a, src.indexOf('\n}\n', a) + 3);
  };
  const prepSrc = sliceFn(staking, 'export async function prepareSpendReview(').replace(/^export /, '');
  const reviewSrc = sliceFn(popup, 'async function reviewSpend(');

  const pub = '02' + '11'.repeat(32);
  const spk = '0014' + 'ab'.repeat(20);
  const pool = '03be464a' + '00'.repeat(29);
  const otherPool = '03be464a' + '11'.repeat(29);
  const record = { txid: 'a'.repeat(64), vout: 0, signer: pool, atoms: 100000n, confirmed: true };

  const runLeaveFlow = async ({ waitingRecords, ctxOverrides = {} }) => {
    const recordReviews = new Map();
    const prepareSpendReview = new Function(
      'freshRates', 'fetchPools', 'probeGroups', 'stakeCtx', 'migrateOldNotes',
      'stakeRecords', 'STAKE_WORDS', 'poolStepAllowed', 'checkSigner', 'spendGuard',
      'rememberSigner', 'asDeleg', 'newReviewId', 'recordReviews',
      `${prepSrc}\nreturn prepareSpendReview;`,
    )(
      async () => true,
      async () => null,
      async () => [[], []],
      () => ({ stakerPublicKey: () => pub, stakerScript: () => spk, ...ctxOverrides }),
      async () => {},
      {
        STEP_WAITS: 'waits',
        stakingState: async () => ({ row: 4, state: 'in-pool', record }),
        planLeave: () => ({ kind: 'leave', back: 99000n, fee: 1000n }),
        planMove: () => ({ kind: 'move', kept: 99000n, fee: 1000n }),
        waitingRecords,
      },
      STAKE_WORDS,
      () => true,
      (s) => s,
      async () => {},
      async () => {},
      (r) => r,
      () => 'rv-1',
      recordReviews,
    );

    const rv = await prepareSpendReview(null);
    let shownKv = null;
    const reviewSpend = new Function(
      'rpc', 'reviewCard', 'SW', 'poolName', 'NETWORK_ROW', 'poolSizeRow', 'tseq',
      'toast', '$', 'STAKE_SEL', 'renderStake', 'STEP_CHANGED', 'STAKE_WORDS', 'STEP_WAITS', 'stakeFailure',
      `${reviewSrc}\nreturn reviewSpend;`,
    )(
      async (method) => { assert.equal(method, 'stakeSpendReview'); return rv; },
      (_title, _body, kv) => { shownKv = kv; return { m: { remove() {} }, ok: {}, no: {}, st: {} }; },
      STAKE_WORDS,
      (s) => 'Pool ' + s.slice(0, 8),
      ['Network', 'Sequentia testnet'],
      () => null,
      (n) => String(n),
      () => {},
      () => ({ value: '', textContent: '', className: '' }),
      null,
      async () => {},
      'changed',
      STAKE_WORDS,
      'waits',
      (m) => ({ text: m }),
    );
    await reviewSpend(null);
    return { rv, shownKv };
  };

  // 1. HTTP 404 / network error from waitingRecords -> Leave stays open with leaveWaitingUnchecked.
  for (const err of [new Error('HTTP 404'), new TypeError('Failed to fetch')]) {
    const { rv, shownKv } = await runLeaveFlow({ waitingRecords: async () => { throw err; } });
    assert.equal(rv.waitingUnchecked, true);
    assert.deepEqual(rv.waiting, []);
    assert.deepEqual(
      shownKv.find(([k]) => k === STAKE_WORDS.rowWaiting),
      [STAKE_WORDS.rowWaiting, STAKE_WORDS.leaveWaitingUnchecked],
    );
  }

  // 2. 50-unconfirmed saturation in real SR.waitingRecords -> Leave stays open with leaveWaitingUnchecked.
  const sh = await explorerScriptHash(spk);
  const saturatedPage = Array.from({ length: 50 }, (_, i) => ({
    txid: 'f' + i.toString(16).padStart(63, '0'),
    vin: [{ prevout: { scriptpubkey: '0014' + 'ee'.repeat(20) } }],
    vout: [{ scriptpubkey: spk, value: 1000 }],
    status: { confirmed: false },
  }));
  const sat = await runLeaveFlow({
    waitingRecords: SR.waitingRecords,
    ctxOverrides: {
      esplora: async (path) => (path === `/scripthash/${sh}/txs`
        ? { ok: true, status: 200, json: async () => saturatedPage }
        : { ok: false, status: 404, json: async () => null }),
    },
  });
  assert.equal(sat.rv.waitingUnchecked, true);
  assert.deepEqual(
    sat.shownKv.find(([k]) => k === STAKE_WORDS.rowWaiting),
    [STAKE_WORDS.rowWaiting, STAKE_WORDS.leaveWaitingUnchecked],
  );

  // 3. Clean empty waitingRecords -> no unchecked notice.
  const empty = await runLeaveFlow({ waitingRecords: async () => [] });
  assert.equal(empty.rv.waitingUnchecked, false);
  assert.equal(empty.shownKv.find(([k]) => k === STAKE_WORDS.rowWaiting), undefined);

  // 4. Waiting join found -> names its pool.
  const found = await runLeaveFlow({ waitingRecords: async () => [{ signer: otherPool }] });
  assert.equal(found.rv.waitingUnchecked, false);
  assert.deepEqual(
    found.shownKv.find(([k]) => k === STAKE_WORDS.rowWaiting),
    [STAKE_WORDS.rowWaiting, STAKE_WORDS.leaveWaiting('Pool 03be464a')],
  );
});
