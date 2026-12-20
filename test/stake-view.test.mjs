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

test('stakingStateNow surfaces unsaved and popup paintStakeStatus displays STAKE_WORDS.notSaved', async () => {
  const staking = readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  const popup = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
  const sliceFn = (src, name) => {
    const a = src.indexOf(name);
    assert.ok(a >= 0, name);
    return src.slice(a, src.indexOf('\n}\n', a) + 3);
  };

  const pub = '02' + '11'.repeat(32);
  const pool = '03be464a' + '00'.repeat(29);
  const rec = { txid: 'a'.repeat(64), vout: 0, signer: pool, atoms: 100000n, confirmed: true };
  let nextState = null;

  const stateSrc = sliceFn(staking, 'export async function stakingStateNow(').replace(/^export /, '');
  const stakingStateNow = new Function(
    'supported', 'currentStakerKey', 'fetchPools', 'probeGroups', 'stakeCtx', 'stakerScript',
    'validKnownRecord', 'claimLegacyNotice', 'migrateOldNotes', 'stakeRecords', 'lastInForce', 'walletGen',
    `${stateSrc}\nreturn stakingStateNow;`,
  )(
    () => true,
    () => pub,
    async () => null,
    async () => [[], []],
    () => ({ stakerPublicKey: () => pub, stakerScript: () => '0014' + 'ab'.repeat(20) }),
    () => '0014' + 'ab'.repeat(20),
    (r) => r,
    () => {},
    async () => {},
    { stakingState: async () => nextState, takeNotice: () => [], takeWithdrawn: () => [] },
    null,
    0,
  );

  nextState = { state: 'in-pool', row: 4, record: rec, unsaved: true, tip: 10 };
  const unsavedRes = await stakingStateNow(null);
  assert.equal(unsavedRes.unsaved, true, 'stakingStateNow forwards unsaved: true');

  nextState = { state: 'in-pool', row: 4, record: rec, tip: 10 };
  const savedRes = await stakingStateNow(null);
  assert.equal(savedRes.unsaved, false, 'stakingStateNow forwards unsaved: false when absent');

  // Render paintStakeStatus with minimal DOM stubs.
  const makeEl = (tag = 'div') => {
    const classes = new Set();
    const children = [];
    return {
      tag,
      id: '',
      className: '',
      textContent: '',
      disabled: false,
      style: {},
      dataset: {},
      children,
      set innerHTML(_v) { children.length = 0; },
      appendChild(c) { children.push(c); return c; },
      querySelectorAll() { return children.filter((c) => c.dataset && c.dataset.poolStep === '1'); },
      focus() {},
      classList: {
        toggle(cls, on) { if (on) classes.add(cls); else classes.delete(cls); },
        contains(cls) { return classes.has(cls); },
      },
    };
  };
  const els = {
    stakeNext: makeEl('div'),
    stakeMsg: makeEl('div'),
    btnDelegate: makeEl('button'),
    btnLeavePool: makeEl('button'),
    stakeStatus: makeEl('div'),
    stakeWaiting: makeEl('div'),
    stakeRates: makeEl('div'),
    stakeSigner: makeEl('input'),
  };
  const paintSrc = sliceFn(popup, 'function paintStakeStatus(');
  const runPaint = (stakingSnapshot) => {
    const STAKE = { supported: true, stakerKey: pub, staking: stakingSnapshot, rates: { read: true, failed: false } };
    const fn = new Function(
      'STAKE', 'NOTICES_FOR', 'STAKE_NOTICES', 'withdrawTakenNotices', 'SW', '$', 'el',
      'stakeFailure', 'showStakeError', 'renderStake', 'poolName', 'tseq', 'reviewSpend',
      'REJOIN_WORDS', 'STAKE_SEL', 'BAD_POOL_KEY', 'reviewJoin', 'CHOOSING_ANOTHER',
      'sendAllHomeButton', 'ratesReady', 'poolStepAllowed', 'renderStakes',
      `${paintSrc}\nreturn paintStakeStatus;`,
    )(
      STAKE, pub, [], () => {}, STAKE_WORDS, (id) => els[id],
      (tag, cls, text) => { const e = makeEl(tag); e.className = cls || ''; e.textContent = text || ''; return e; },
      (m) => ({ text: m }),
      () => {},
      async () => {},
      (s) => 'Pool ' + String(s).slice(0, 8),
      (a) => String(a),
      async () => {},
      { 6: 'joinLate', 7: 'joinPaid', 8: 'joinPayHeld', 9: 'joinUnseen' },
      null,
      'bad pool key',
      async () => {},
      false,
      () => makeEl('button'),
      () => true,
      () => true,
      async () => {},
    );
    fn();
  };

  runPaint({ ...unsavedRes, notices: [], withdrawn: [] });
  assert.ok(els.stakeWaiting.textContent.includes(STAKE_WORDS.notSaved), 'paintStakeStatus displays STAKE_WORDS.notSaved when unsaved is true');
  assert.equal(els.stakeWaiting.classList.contains('hide'), false);

  runPaint({ ...savedRes, notices: [], withdrawn: [] });
  assert.ok(!els.stakeWaiting.textContent.includes(STAKE_WORDS.notSaved), 'paintStakeStatus omits STAKE_WORDS.notSaved when unsaved is false');
});

test('popup treats STAKE_WORDS.joinFamiliesApart as shared step text and attaches sendAllHomeButton', async () => {
  const popup = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
  const sliceFn = (src, name) => {
    const a = src.indexOf(name);
    assert.ok(a >= 0, name);
    return src.slice(a, src.indexOf('\n}\n', a) + 3);
  };
  const stepTextsStart = popup.indexOf('const STEP_TEXTS = [');
  assert.ok(stepTextsStart >= 0, 'STEP_TEXTS present');
  const stepTextsDecl = popup.slice(stepTextsStart, popup.indexOf('];', stepTextsStart) + 2);
  const failureSrc = sliceFn(popup, 'function stakeFailure(');

  const { STEP_TEXTS, stakeFailure } = new Function(
    'STEP_CHANGED', 'RATES_NOT_READ', 'STEP_WAITS', 'LEAVE_UNAFFORDABLE', 'MOVE_UNAFFORDABLE',
    'REFUSED_FEE', 'REFUSED_OTHER', 'BAD_POOL_KEY', 'STAKE_WORDS', 'SW', 'REVIEW_ENDED',
    `${stepTextsDecl}\n${failureSrc}\nreturn { STEP_TEXTS, stakeFailure };`,
  )(
    SR.STEP_CHANGED, SR.RATES_NOT_READ, SR.STEP_WAITS, SR.LEAVE_UNAFFORDABLE, SR.MOVE_UNAFFORDABLE,
    SR.REFUSED_FEE, SR.REFUSED_OTHER, SR.BAD_POOL_KEY, STAKE_WORDS, STAKE_WORDS, [],
  );

  assert.ok(STEP_TEXTS.includes(STAKE_WORDS.joinFamiliesApart), 'STEP_TEXTS includes joinFamiliesApart');
  assert.equal(
    stakeFailure(STAKE_WORDS.joinFamiliesApart).text,
    STAKE_WORDS.joinFamiliesApart,
    'joinFamiliesApart is shown as-is without "Failed: " prefix',
  );

  // Exercise both btnDelegate.onclick and paintStakeStatus's stakeJoinAgain button when reviewJoin throws joinFamiliesApart / joinCoinsConfidential.
  const makeEl = (tag = 'div') => {
    const classes = new Set();
    const children = [];
    return {
      tag,
      id: '',
      className: '',
      value: '',
      textContent: '',
      disabled: false,
      style: {},
      dataset: {},
      children,
      set innerHTML(_v) { children.length = 0; },
      appendChild(c) { children.push(c); return c; },
      querySelectorAll() { return children.filter((c) => c.dataset && c.dataset.poolStep === '1'); },
      focus() {},
      classList: {
        toggle(cls, on) { if (on) classes.add(cls); else classes.delete(cls); },
        contains(cls) { return classes.has(cls); },
      },
    };
  };
  const findById = (root, id) => {
    if (root.id === id) return root;
    for (const c of root.children || []) { const hit = findById(c, id); if (hit) return hit; }
    return null;
  };

  const btnStart = popup.indexOf("$('btnDelegate').onclick = async () => {");
  assert.ok(btnStart >= 0, 'btnDelegate.onclick present');
  const btnEnd = popup.indexOf('\n};\n', btnStart) + 4;
  const btnSrc = popup.slice(btnStart, btnEnd);
  const paintSrc = sliceFn(popup, 'function paintStakeStatus(');
  const sendAllBtnSrc = sliceFn(popup, 'function sendAllHomeButton(');
  const hasShowStakeError = popup.includes('function showStakeError(');
  const showErrSrc = hasShowStakeError ? sliceFn(popup, 'function showStakeError(') : '';

  const pub = '02' + '11'.repeat(32);
  const pool = '03be464a' + '00'.repeat(29);

  for (const errMsg of [STAKE_WORDS.joinFamiliesApart, STAKE_WORDS.joinCoinsConfidential, STAKE_WORDS.joinCoinsArriving]) {
    const els = {
      stakeNext: makeEl('div'),
      stakeMsg: makeEl('div'),
      btnDelegate: makeEl('button'),
      btnLeavePool: makeEl('button'),
      stakeStatus: makeEl('div'),
      stakeWaiting: makeEl('div'),
      stakeRates: makeEl('div'),
      stakeSigner: makeEl('input'),
    };
    els.stakeSigner.value = pool;
    const STAKE = {
      supported: true,
      stakerKey: pub,
      delegation: null,
      staking: { state: 'rejoin', row: 9, family: { id: 'f1', row: 9, signer: pool }, notices: [], withdrawn: [] },
      rates: { read: true, failed: false },
    };

    const runHarness = new Function(
      'STAKE', 'STAKE_SEL', 'NOTICES_FOR', 'STAKE_NOTICES', 'withdrawTakenNotices', 'SW', '$', 'el',
      'stakeFailure', 'renderStake', 'poolName', 'tseq', 'reviewSpend', 'REJOIN_WORDS',
      'BAD_POOL_KEY', 'reviewJoin', 'CHOOSING_ANOTHER', 'ratesReady', 'poolStepAllowed',
      'renderStakes', 'sendAllHome',
      `${sendAllBtnSrc}\n${showErrSrc}\n${paintSrc}\n${btnSrc}\nreturn { paintStakeStatus };`,
    )(
      STAKE, pool, pub, [], () => {}, STAKE_WORDS, (id) => els[id],
      (tag, cls, text) => { const e = makeEl(tag); e.className = cls || ''; e.textContent = text || ''; return e; },
      stakeFailure,
      async () => {},
      (s) => 'Pool ' + String(s).slice(0, 8),
      (a) => String(a),
      async () => {},
      { 6: 'joinLate', 7: 'joinPaid', 8: 'joinPayHeld', 9: 'joinUnseen' },
      SR.BAD_POOL_KEY,
      async () => { throw new Error(errMsg); },
      false,
      () => true,
      () => true,
      async () => {},
      async () => {},
    );

    // 1. Trigger via btnDelegate.
    await els.btnDelegate.onclick();
    const expectWayOut = errMsg === STAKE_WORDS.joinFamiliesApart || errMsg === STAKE_WORDS.joinCoinsConfidential;
    assert.equal(els.stakeMsg.textContent, errMsg);
    assert.equal(!!findById(els.stakeMsg, 'btnSendAllHome'), expectWayOut, `btnDelegate way-out button for: ${errMsg}`);

    // 2. Trigger via stakeJoinAgain button rendered by paintStakeStatus.
    els.stakeMsg.textContent = '';
    els.stakeMsg.innerHTML = '';
    runHarness.paintStakeStatus();
    const againBtn = findById(els.stakeNext, 'stakeJoinAgain');
    assert.ok(againBtn, 'stakeJoinAgain rendered in row 9');
    await againBtn.onclick();
    assert.equal(els.stakeMsg.textContent, errMsg);
    assert.equal(!!findById(els.stakeMsg, 'btnSendAllHome'), expectWayOut, `stakeJoinAgain way-out button for: ${errMsg}`);
  }
});

test('extension retains both stake locks; bonding is owned by the web wallet', () => {
  // This checkout exposes delegation, discovery and unbonding, not a bond creator.
  const source = readFileSync(new URL('../src/staking.js', import.meta.url), 'utf8');
  assert.match(source, /for \(const csv of stakeRecords.STAKE_CSVS\)/);
  assert.match(source, /stakeRecords.executeUnbond\(ctx, r.plan, state\)/);
  assert.equal(TIME_CSV, (1 << 22) | 2532);
  assert.match(lockWords(TIME_CSV), /about 15 days/);
  assert.match(lockWords(HEIGHT_CSV), /about 30 days \(43,200 blocks\)/);
});
