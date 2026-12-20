import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reserveRefresh, deferredLeaf, instantBudgetRefusal, BUDGET_RECEIVE_LINE } from '../src/deferred-leaf.js';
import { receiveView } from '../src/receive-view.js';
import { DEFAULT_WORDS } from '../vendor/default-arca.js';
const tick = () => new Promise(resolve => setImmediate(resolve));

test('deposits are nonblocking, coalesced while running, and retry after failure', async () => {
  let reject, calls = 0, failures = 0;
  const defer = deferredLeaf({ current: () => 1, send: () => { calls++; return new Promise((_, no) => { reject = no; }); }, failed: () => failures++ });
  assert.equal(defer('deposits'), undefined);
  defer('deposits');
  await tick();
  assert.equal(calls, 1);
  defer('deposits');
  reject(new Error('offline'));
  await tick();
  assert.equal(failures, 1);
  defer('deposits');
  await tick();
  assert.equal(calls, 2);
  reject(new Error('offline'));
  await tick();
});

test('wallet switches invalidate old background work and allow new work', async () => {
  let generation = 1;
  const calls = [];
  const defer = deferredLeaf({ current: () => generation, send: (...args) => calls.push(args) });
  defer('refresh_received');
  generation++;
  defer('refresh_received');
  await tick();
  assert.deepEqual(calls, [['refresh_received', 2]]);
});

test('only instant-budget refusals change Receive copy', () => {
  assert.equal(instantBudgetRefusal(new Error('would hold out of round 100 past its instant budget of 10')), true);
  for (const message of ['network unavailable', 'out of round', 'operator bond missing']) assert.equal(instantBudgetRefusal({ message }), false);
  assert.equal(receiveView({ isCode: false, instantBudget: true }).line, BUDGET_RECEIVE_LINE);
  assert.equal(receiveView({ isCode: false }).line, DEFAULT_WORDS.receiveLine);
  assert.equal(receiveView({ isCode: true }).line, DEFAULT_WORDS.receiveLine);
  assert.equal(receiveView({ instantBudget: true }, { confidential: true, conf: true }).line, DEFAULT_WORDS.receiveTipConf);
});


test('refresh reservations suppress five second retries and respect payment quiet time', () => {
  const S = { open: true, defaultMode: true, quietUntil: 0 };
  assert.equal(reserveRefresh(S, 1000, 120000), true);
  for (let now = 6000; now < 121000; now += 5000) assert.equal(reserveRefresh(S, now, 120000), false);
  S.quietUntil = 200000;
  assert.equal(reserveRefresh(S, 121000, 120000), false);
  assert.equal(reserveRefresh(S, 200000, 120000), true);
  S.open = false;
  assert.equal(reserveRefresh(S, 400000, 120000), false);
  S.open = true; S.defaultMode = false;
  assert.equal(reserveRefresh(S, 400000, 120000), false);
});

test('exact bond refusals distinguish missing pricing from exhausted budget', () => {
  assert.equal(instantBudgetRefusal("with this payment the wallet would hold out of round 100 atoms of the reference unit at this node's rates, past its instant budget of 10 (100 millionths of the bond's 100000): it takes the rest after the next round, once what it holds is refreshed"), true);
  assert.equal(instantBudgetRefusal("this wallet's node has no rate for asset abc, so it cannot weigh what it holds out of round against its instant budget; it takes no payment out of round until it can"), false);
});

test('deposit slices yield, finish once, and stop on wallet changes or closure', async () => {
  for (const stop of ['finish', 'generation', 'close', 'throw']) {
    let generation = 1, open = true, calls = 0, done = 0, failures = 0;
    const events = [];
    const defer = deferredLeaf({
      current: () => generation, open: () => open,
      send: async () => {
        calls++; events.push('slice');
        if (calls === 1) setTimeout(() => {
          events.push('person');
          if (stop === 'generation') generation++;
          if (stop === 'close') open = false;
        }, 0);
        if (stop === 'throw') throw Error('offline');
        return { result: { more: calls < 3 } };
      },
      complete: () => done++, failed: () => failures++,
    });
    defer('deposits');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(calls, stop === 'finish' ? 3 : 1);
    assert.equal(done, stop === 'finish' ? 1 : 0);
    if (stop === 'finish') assert.deepEqual(events, ['slice', 'person', 'slice', 'slice']);
    if (stop === 'throw') {
      defer('deposits');
      await tick();
      assert.equal(failures, 2);
    }
  }
});
