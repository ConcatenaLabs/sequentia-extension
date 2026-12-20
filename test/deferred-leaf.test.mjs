import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deferredLeaf, instantBudgetRefusal, BUDGET_RECEIVE_LINE } from '../src/deferred-leaf.js';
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
  assert.equal(instantBudgetRefusal(new Error('would hold out of round 100 past its instant budget 10')), true);
  for (const message of ['network unavailable', 'out of round', 'operator bond missing']) assert.equal(instantBudgetRefusal({ message }), false);
  assert.equal(receiveView({ isCode: false, instantBudget: true }).line, BUDGET_RECEIVE_LINE);
  assert.equal(receiveView({ isCode: false }).line, DEFAULT_WORDS.receiveLine);
  assert.equal(receiveView({ isCode: true }).line, DEFAULT_WORDS.receiveLine);
  assert.equal(receiveView({ instantBudget: true }, { confidential: true, conf: true }).line, DEFAULT_WORDS.receiveTipConf);
});

test('host schedules upkeep after catch-up and receive refusal with a queue-time wallet guard', () => {
  const host = readFileSync(new URL('../offscreen-leaves.js', import.meta.url), 'utf8');
  assert.match(host, /if \(args.deposits === false\) deferLeaf\('deposits', generation\)/);
  assert.match(host, /command === 'receive' && instantBudgetRefusal\(e\).*deferLeaf\('refresh_received'/);
  assert.match(host, /args.generation !== walletGeneration \|\| !S.open/);
  const mode = readFileSync(new URL('../src/default-mode.js', import.meta.url), 'utf8');
  assert.match(mode, /instantBudget = instantBudgetRefusal\(e\)/);
  assert.match(mode, /instantBudget: true/);
});
