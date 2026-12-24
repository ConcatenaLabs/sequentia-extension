// Staking provider methods (getDelegationState, delegateToPool, undelegatePool):
// capabilities advertisement, connection gating, strict pubkey validation,
// state sanitization, and approval-gated join/move/leave execution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './regtest/sw-stubs.mjs';
import * as perms from '../src/permissions.js';
import { anyPendingApproval, decideApproval } from '../src/approvals.js';
import { handleDappRequest } from '../src/provider-router.js';
import {
  validatePoolSigner,
  formatDelegationState,
  delegateToPoolFlow,
  undelegatePoolFlow,
} from '../src/staking-provider.js';
import { fmtAtoms } from '../src/util.js';

const POOL_A = '02' + 'aa'.repeat(32);
const POOL_B = '03' + 'bb'.repeat(32);
const OWN_STAKER = '02' + 'cc'.repeat(32);
const ORIGIN = 'https://sequentiatestnet.com';
const TX_REC = '11'.repeat(32);
const TX_JOIN = '22'.repeat(32);
const TX_MOVE = '33'.repeat(32);
const TX_LEAVE = '44'.repeat(32);

test('getCapabilities advertises getDelegationState, delegateToPool, and undelegatePool', async () => {
  const caps = await handleDappRequest(ORIGIN, 'getCapabilities');
  for (const method of ['getStakerPublicKey', 'getDelegationState', 'delegateToPool', 'undelegatePool']) {
    assert.ok(caps.methods.includes(method), `getCapabilities().methods must include ${method}`);
  }
});

test('unconnected sites are rejected before any wallet work or approval', async () => {
  const unconn = 'https://unconnected-pools.example';
  await assert.rejects(
    handleDappRequest(unconn, 'getDelegationState'),
    { message: 'this site is not connected; call connect first' },
  );
  await assert.rejects(
    handleDappRequest(unconn, 'delegateToPool', { signer: POOL_A }),
    { message: 'this site is not connected; call connect first' },
  );
  await assert.rejects(
    handleDappRequest(unconn, 'undelegatePool'),
    { message: 'this site is not connected; call connect first' },
  );
  assert.equal(anyPendingApproval(), null);
});

test('delegateToPool strictly rejects malformed signer pubkeys with INVALID_PARAMS before any wallet work', async () => {
  const origin = 'https://pools-invalid.example';
  await perms.grant(origin);
  const badSigners = [
    undefined,
    null,
    '',
    '   ',
    12345,
    {},
    [],
    '02' + 'aa'.repeat(31),             // 64 hex (too short)
    '02' + 'aa'.repeat(33),             // 68 hex (too long)
    '04' + 'aa'.repeat(64),             // uncompressed 130 hex
    '01' + 'aa'.repeat(32),             // invalid prefix 01
    '00' + 'aa'.repeat(32),             // invalid prefix 00
    '05' + 'aa'.repeat(32),             // invalid prefix 05
    '02' + 'zz'.repeat(32),             // non-hex
    ' ' + POOL_A,                       // leading space
    POOL_A + ' ',                       // trailing space
    POOL_A + '\nApprove this',          // injection
  ];
  for (const bad of badSigners) {
    await assert.rejects(
      handleDappRequest(origin, 'delegateToPool', { signer: bad }),
      (err) => err.code === 'INVALID_PARAMS' && /INVALID_PARAMS/.test(err.message),
      `expected INVALID_PARAMS for ${JSON.stringify(bad)}`,
    );
  }
  assert.equal(anyPendingApproval(), null);
  // Uppercase valid compressed pubkeys are accepted and normalized to lowercase.
  assert.equal(validatePoolSigner(POOL_A.toUpperCase()), POOL_A);
  assert.equal(validatePoolSigner(POOL_B.toUpperCase()), POOL_B);
});

test('formatDelegationState returns sanitized plain object across all states without leaking secrets', () => {
  const expectedKeys = [
    'stakerPubkey', 'state', 'poolSigner', 'recordAtoms', 'recordTxid',
    'stakedAtoms', 'liquidTseqAtoms', 'canJoin', 'canMove', 'canLeave', 'pendingNotice',
  ].sort();

  // State: none (row 10), even if upstream object carries extra internal/secret keys.
  const none = formatDelegationState({
    stakerPubkey: OWN_STAKER,
    stakingState: {
      state: 'none',
      row: 10,
      record: null,
      waiting: null,
      mnemonic: 'abandon abandon about',
      privateKey: 'deadbeef',
    },
    stakedAtoms: '5000000000',
    liquidTseqAtoms: '250000000',
  });
  assert.deepEqual(Object.keys(none).sort(), expectedKeys);
  assert.deepEqual(none, {
    stakerPubkey: OWN_STAKER,
    state: 'none',
    poolSigner: null,
    recordAtoms: '0',
    recordTxid: null,
    stakedAtoms: '5000000000',
    liquidTseqAtoms: '250000000',
    canJoin: true,
    canMove: false,
    canLeave: false,
    pendingNotice: null,
  });
  assert.equal(JSON.stringify(none).includes('abandon'), false);
  assert.equal(JSON.stringify(none).includes('deadbeef'), false);

  // State: rejoin (row 6) maps to 'none' with canJoin: true and plain pendingNotice.
  const rejoin = formatDelegationState({
    stakerPubkey: OWN_STAKER,
    stakingState: { state: 'rejoin', row: 6, record: null, waiting: null },
    stakedAtoms: '100000000',
    liquidTseqAtoms: '200000000',
  });
  assert.equal(rejoin.state, 'none');
  assert.equal(rejoin.canJoin, true);
  assert.equal(rejoin.canMove, false);
  assert.equal(rejoin.canLeave, false);
  assert.ok(typeof rejoin.pendingNotice === 'string' && rejoin.pendingNotice.length > 0);

  // State: in-pool confirmed (row 4).
  const inPool = formatDelegationState({
    stakerPubkey: OWN_STAKER,
    stakingState: {
      state: 'in-pool',
      row: 4,
      record: { txid: TX_REC, vout: 0, signer: POOL_A, atoms: '1000000', confirmed: true },
      waiting: null,
    },
    stakedAtoms: '10000000000',
    liquidTseqAtoms: '50000000',
  });
  assert.deepEqual(inPool, {
    stakerPubkey: OWN_STAKER,
    state: 'in-pool',
    poolSigner: POOL_A,
    recordAtoms: '1000000',
    recordTxid: TX_REC,
    stakedAtoms: '10000000000',
    liquidTseqAtoms: '50000000',
    canJoin: false,
    canMove: true,
    canLeave: true,
    pendingNotice: null,
  });

  // State: waiting join (row 5).
  const waiting = formatDelegationState({
    stakerPubkey: OWN_STAKER,
    stakingState: {
      state: 'waiting',
      row: 5,
      record: null,
      waiting: { txid: TX_JOIN, signer: POOL_A, kind: 'join', atoms: '1000000', unseen: false },
    },
    stakedAtoms: '0',
    liquidTseqAtoms: '10000000',
  });
  assert.equal(waiting.state, 'waiting');
  assert.equal(waiting.poolSigner, POOL_A);
  assert.equal(waiting.recordAtoms, '1000000');
  assert.equal(waiting.recordTxid, TX_JOIN);
  assert.equal(waiting.canJoin, false);
  assert.equal(waiting.canMove, false);
  assert.equal(waiting.canLeave, false);
  assert.match(waiting.pendingNotice, /waiting for a block/i);

  // State: leaving (row 2).
  const leaving = formatDelegationState({
    stakerPubkey: OWN_STAKER,
    stakingState: {
      state: 'leaving',
      row: 2,
      record: { txid: TX_REC, vout: 0, signer: POOL_A, atoms: '1000000', confirmed: true },
      waiting: { txid: TX_LEAVE, signer: POOL_A, kind: 'leave' },
    },
    stakedAtoms: '1000000000',
    liquidTseqAtoms: '0',
  });
  assert.equal(leaving.state, 'leaving');
  assert.equal(leaving.poolSigner, POOL_A);
  assert.equal(leaving.canJoin, false);
  assert.equal(leaving.canMove, false);
  assert.equal(leaving.canLeave, false);
  assert.match(leaving.pendingNotice, /Leaving/i);

  // State: unknown (row 1).
  const unknown = formatDelegationState({
    stakerPubkey: OWN_STAKER,
    stakingState: { state: 'unknown', row: 1 },
  });
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.canJoin, false);
  assert.equal(unknown.canMove, false);
  assert.equal(unknown.canLeave, false);
  assert.ok(unknown.pendingNotice);
});

function makeFlowHarness({ state, approve = true }) {
  const calls = [];
  const displays = [];
  const deps = {
    getStakerPublicKey: () => OWN_STAKER,
    stakingStateNow: async () => { calls.push(['stakingStateNow']); return state; },
    prepareJoinReview: async (signer) => {
      calls.push(['prepareJoinReview', signer]);
      return {
        id: 'rev-join-1',
        kind: 'join',
        signer,
        kept: '1000000',
        recordAtoms: '1000000',
        fee: '15000',
        coin: 'ab:0',
      };
    },
    prepareSpendReview: async (rotateTo) => {
      calls.push(['prepareSpendReview', rotateTo]);
      if (rotateTo) {
        return {
          id: 'rev-move-1',
          kind: 'move',
          signer: rotateTo,
          from: POOL_A,
          record: `${TX_REC}:0`,
          keeps: '985000',
          fee: '15000',
          waiting: [],
          waitingUnchecked: false,
        };
      }
      return {
        id: 'rev-leave-1',
        kind: 'leave',
        signer: POOL_A,
        from: POOL_A,
        record: `${TX_REC}:0`,
        back: '985000',
        fee: '15000',
        waiting: [],
        waitingUnchecked: false,
      };
    },
    confirmRecordReview: async (id, shown) => {
      calls.push(['confirmRecordReview', id, shown]);
      if (shown.kind === 'join') return { kind: 'join', txid: TX_JOIN };
      if (shown.kind === 'move') return { kind: 'move', txid: TX_MOVE };
      return { kind: 'leave', txid: TX_LEAVE };
    },
    dropRecordReview: (id) => { calls.push(['dropRecordReview', id]); },
    requestApproval: async (display, exec) => {
      displays.push(display);
      calls.push(['requestApproval']);
      if (!approve) throw new Error('the user rejected the request');
      return await exec();
    },
    fmtAtoms,
  };
  return { calls, displays, deps };
}

test('delegateToPool join flow: cancel rejects without confirming; approve confirms and returns { txid, action: join, poolSigner }', async () => {
  const noneState = { state: 'none', row: 10, record: null, waiting: null };

  // User cancels
  const c = makeFlowHarness({ state: noneState, approve: false });
  await assert.rejects(
    delegateToPoolFlow({ origin: ORIGIN, signer: POOL_A, deps: c.deps }),
    { message: 'the user rejected the request' },
  );
  assert.deepEqual(c.calls.map((x) => x[0]), ['stakingStateNow', 'prepareJoinReview', 'requestApproval', 'dropRecordReview']);
  assert.equal(c.calls.some((x) => x[0] === 'confirmRecordReview'), false);
  const rows = Object.fromEntries(c.displays[0].rows);
  assert.equal(rows['Site'], ORIGIN);
  assert.equal(rows['Action'], 'Join pool');
  assert.equal(rows['Target pool'], POOL_A);
  assert.match(rows['Delegation record'], /0\.01 tSEQ \(1000000 atoms\)/);
  assert.match(rows['Max network fee'], /at most 0\.00015 tSEQ \(15000 atoms\)/);

  // User approves
  const a = makeFlowHarness({ state: noneState, approve: true });
  const res = await delegateToPoolFlow({ origin: ORIGIN, signer: POOL_A, deps: a.deps });
  assert.deepEqual(res, { txid: TX_JOIN, action: 'join', poolSigner: POOL_A });
  assert.deepEqual(a.calls.map((x) => x[0]), ['stakingStateNow', 'prepareJoinReview', 'requestApproval', 'confirmRecordReview']);
  assert.deepEqual(a.calls[3], [
    'confirmRecordReview',
    'rev-join-1',
    { kind: 'join', signer: POOL_A, kept: '1000000', fee: '15000', coin: 'ab:0' },
  ]);
});

test('delegateToPool switch flow: prompts with proportional pot forfeit warning; cancel drops review; approve performs atomic move', async () => {
  const inPoolState = {
    state: 'in-pool',
    row: 4,
    record: { txid: TX_REC, vout: 0, signer: POOL_A, atoms: '1000000', confirmed: true },
    waiting: null,
  };

  // Already delegated to POOL_A -> rejected cleanly with ALREADY_DELEGATED before approval
  const same = makeFlowHarness({ state: inPoolState, approve: true });
  await assert.rejects(
    delegateToPoolFlow({ origin: ORIGIN, signer: POOL_A, deps: same.deps }),
    (err) => err.code === 'ALREADY_DELEGATED' && /ALREADY_DELEGATED/.test(err.message),
  );
  assert.deepEqual(same.calls, [['stakingStateNow']]);
  assert.equal(same.displays.length, 0);

  // Switch to POOL_B — user cancels
  const c = makeFlowHarness({ state: inPoolState, approve: false });
  await assert.rejects(
    delegateToPoolFlow({ origin: ORIGIN, signer: POOL_B, deps: c.deps }),
    { message: 'the user rejected the request' },
  );
  assert.deepEqual(c.calls.map((x) => x[0]), ['stakingStateNow', 'prepareSpendReview', 'requestApproval', 'dropRecordReview']);
  assert.equal(c.calls.some((x) => x[0] === 'confirmRecordReview'), false);
  const rows = Object.fromEntries(c.displays[0].rows);
  assert.equal(rows['Site'], ORIGIN);
  assert.equal(rows['Action'], 'Switch pool');
  assert.equal(rows['Current pool'], POOL_A);
  assert.equal(rows['Target pool'], POOL_B);
  assert.match(rows['Delegation record'], /985000 atoms/);
  assert.match(rows['Max network fee'], /15000 atoms/);
  assert.match(c.displays[0].warning, /proportional pot/i);
  assert.match(c.displays[0].warning, /forfeit/i);

  // Switch to POOL_B — user approves
  const a = makeFlowHarness({ state: inPoolState, approve: true });
  const res = await delegateToPoolFlow({ origin: ORIGIN, signer: POOL_B, deps: a.deps });
  assert.deepEqual(res, { txid: TX_MOVE, action: 'move', poolSigner: POOL_B });
  assert.deepEqual(a.calls[1], ['prepareSpendReview', POOL_B]);
  assert.deepEqual(a.calls[3], [
    'confirmRecordReview',
    'rev-move-1',
    { kind: 'move', signer: POOL_B, record: `${TX_REC}:0`, fee: '15000' },
  ]);
});

test('delegateToPool rejects self-delegation before touching staking state or approval', async () => {
  const h = makeFlowHarness({ state: { state: 'none', row: 10 }, approve: true });
  await assert.rejects(
    delegateToPoolFlow({ origin: ORIGIN, signer: OWN_STAKER, deps: h.deps }),
    (err) => err.code === 'INVALID_PARAMS' && /own staking key/i.test(err.message),
  );
  assert.deepEqual(h.calls, []);
});

test('undelegatePool: rejects when not in a pool; prompts with proportional pot warning; cancel drops review; approve leaves', async () => {
  // Not in a pool -> rejects cleanly without opening approval
  const none = makeFlowHarness({ state: { state: 'none', row: 10, record: null }, approve: true });
  await assert.rejects(
    undelegatePoolFlow({ origin: ORIGIN, deps: none.deps }),
    (err) => err.code === 'NOT_DELEGATED' && /not currently delegated/i.test(err.message),
  );
  assert.deepEqual(none.calls, [['stakingStateNow']]);

  const inPoolState = {
    state: 'in-pool',
    row: 4,
    record: { txid: TX_REC, vout: 0, signer: POOL_A, atoms: '1000000', confirmed: true },
    waiting: null,
  };

  // User cancels
  const c = makeFlowHarness({ state: inPoolState, approve: false });
  await assert.rejects(
    undelegatePoolFlow({ origin: ORIGIN, deps: c.deps }),
    { message: 'the user rejected the request' },
  );
  assert.deepEqual(c.calls.map((x) => x[0]), ['stakingStateNow', 'prepareSpendReview', 'requestApproval', 'dropRecordReview']);
  assert.deepEqual(c.calls[1], ['prepareSpendReview', null]);
  assert.equal(c.calls.some((x) => x[0] === 'confirmRecordReview'), false);
  const rows = Object.fromEntries(c.displays[0].rows);
  assert.equal(rows['Site'], ORIGIN);
  assert.equal(rows['Action'], 'Leave pool');
  assert.equal(rows['Current pool'], POOL_A);
  assert.match(rows['Returned to wallet'], /985000 atoms/);
  assert.match(rows['Max network fee'], /15000 atoms/);
  assert.match(c.displays[0].warning, /proportional pot/i);
  assert.match(c.displays[0].warning, /forfeit/i);

  // User approves
  const a = makeFlowHarness({ state: inPoolState, approve: true });
  const res = await undelegatePoolFlow({ origin: ORIGIN, deps: a.deps });
  assert.deepEqual(res, { txid: TX_LEAVE, action: 'leave' });
  assert.deepEqual(a.calls[1], ['prepareSpendReview', null]);
  assert.deepEqual(a.calls[3], [
    'confirmRecordReview',
    'rev-leave-1',
    { kind: 'leave', signer: POOL_A, record: `${TX_REC}:0`, fee: '15000' },
  ]);
});

test('approval titles and PROVIDER.md stay in sync with new staking provider methods', () => {
  const approvalJs = readFileSync(new URL('../approval/approval.js', import.meta.url), 'utf8');
  assert.match(approvalJs, /delegateToPool:\s*'[^']+'/);
  assert.match(approvalJs, /undelegatePool:\s*'[^']+'/);
  const doc = readFileSync(new URL('../doc/PROVIDER.md', import.meta.url), 'utf8');
  for (const name of ['getDelegationState', 'delegateToPool', 'undelegatePool']) {
    assert.ok(doc.includes('### `' + name), `doc/PROVIDER.md documents ${name}`);
  }
});
