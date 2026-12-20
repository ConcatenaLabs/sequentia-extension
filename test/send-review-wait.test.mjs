import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reviewWait } from '../src/send-review-wait.js';
import { slicedSync } from '../src/sliced-sync.js';
import { createQueue, PERSON, PASS } from '../src/leaf-queue.js';
const pause = () => new Promise(r => setTimeout(r, 10));
test('sync yields to a person between budgeted slices', async () => {
  const seen = [];
  let release;
  const q = createQueue({ send: async (op, a) => {
    seen.push(a.command);
    if (seen.length === 1) { assert.equal(a.args.budget_ms, 100); await new Promise(r => release = r); return { result: { more: true } }; }
    return { result: {} };
  } });
  const sync = slicedSync((op, a) => q.call(op, a, PASS), {});
  await pause();
  const person = q.call('run', { command: 'review' }, PERSON);
  assert.equal(q.stats().waiting, 1);
  release();
  await Promise.all([sync, person]);
  assert.deepEqual(seen, ['sync', 'review', 'sync']);
});
for (const failure of [false, true]) test('waiting feedback clears on ' + (failure ? 'error' : 'completion'), async () => {
  const lines = [];
  const w = reviewWait({ say: s => lines.push(s), busy: async () => true, delay: 1 });
  const pending = deferred();
  const result = w.run(pending.promise);
  await pause();
  assert.match(lines.at(-1), /earlier step/);
  if (failure) pending.reject(new Error('no')); else pending.resolve({});
  try { await result; } catch {}
  finally { w.close(); }
  assert.equal(lines.at(-1), '');
});
test('stalled review has a bounded recovery message', async () => {
  const w = reviewWait({ say() {}, timeout: 5 });
  await assert.rejects(w.run(new Promise(() => {})), /Nothing has been sent/);
  w.close();
});
test('feedback follows a review waiting behind an in-flight command', async () => {
  let release;
  const q = createQueue({ send: async op => {
    if (op === 'upkeep') await new Promise(r => release = r);
  } });
  const upkeep = q.call('upkeep');
  await pause();
  const lines = [];
  const w = reviewWait({ say: s => lines.push(s), delay: 1,
    busy: async () => !!(q.running() && q.stats().waiting) });
  const review = w.run(q.call('review', {}, PERSON));
  await pause();
  assert.match(lines.at(-1), /earlier step/);
  release();
  await Promise.all([upkeep, review]);
  w.close();
  assert.equal(lines.at(-1), '');
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

test('each moving request gets fresh timers even after the total exceeds 150 seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lines = [];
  const w = reviewWait({ say: text => lines.push(text) });
  t.mock.timers.tick(160_000); // No request means no timers.
  assert.deepEqual(lines, []);
  for (let i = 0; i < 3; i++) {
    const pending = deferred();
    const result = w.run(pending.promise);
    t.mock.timers.tick(100_000);
    await flush();
    assert.match(lines.at(-1), /Preparing your review/);
    pending.resolve({ moving: true });
    assert.deepEqual(await result, { moving: true });
    lines.push('Funds are moving');
    t.mock.timers.tick(60_000); // Includes time beyond the previous request's limit.
    await flush();
    assert.equal(lines.at(-1), 'Funds are moving');
  }
  const stalled = w.run(new Promise(() => {}));
  const rejected = assert.rejects(stalled, /taking too long/);
  t.mock.timers.tick(150_000);
  await rejected;
  w.close();
});

test('a late busy response cannot overwrite the moving status after its request settles', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const probe = deferred(), pending = deferred(), lines = [];
  const w = reviewWait({ say: text => lines.push(text), busy: () => probe.promise });
  const result = w.run(pending.promise);
  t.mock.timers.tick(1800);
  pending.resolve({ moving: true });
  await result;
  lines.push('Funds are moving');
  probe.resolve(true);
  await flush();
  assert.equal(lines.at(-1), 'Funds are moving');
  w.close();
});

function popupHarness() {
  const source = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
  const start = source.indexOf("$('btnDReview').onclick = async () => {");
  const end = source.indexOf('// The host', start);
  const cancel = source.split('\n').find(line => line.includes("if (name !== 'send' && activeSendReview)"));
  const elements = Object.fromEntries(['btnDReview', 'sendDErr', 'sendDTo', 'sendDAmt', 'sendDAsset']
    .map(id => [id, { value: '', textContent: '', disabled: false }]));
  const requests = [], reviews = [];
  const rpc = op => {
    if (op === 'default.reviewBusy') return Promise.resolve(true);
    const request = deferred(); requests.push(request); return request.promise;
  };
  const controls = new Function('$', 'rpc', 'reviewWait', 'defaultReview', `
    let activeSendReview = null, sendDDrainFor = null;
    const MOVE_ASK_MS = 10000;
    ${source.slice(start, end)}
    return { cancel() { const name = 'balance'; ${cancel} }, active() { return activeSendReview; } };
  `)(id => elements[id], rpc, reviewWait, plan => reviews.push(plan));
  return { ...controls, elements, requests, reviews, click: () => elements.btnDReview.onclick() };
}

test('cancelled review A settling late cannot clear review B status or enable its controls', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = popupHarness();
  const a = h.click();
  h.cancel();
  assert.equal(h.elements.btnDReview.disabled, false);
  const b = h.click();
  h.elements.sendDErr.textContent = 'Review B is waiting';
  await a; // A cancellation cleanup runs after B starts.
  assert.equal(h.elements.sendDErr.textContent, 'Review B is waiting');
  assert.equal(h.elements.btnDReview.disabled, true);
  t.mock.timers.tick(1800);
  await flush();
  const status = h.elements.sendDErr.textContent;
  assert.match(status, /earlier step/);
  h.requests[0].resolve({ id: 'A' });
  await flush();
  assert.equal(h.elements.sendDErr.textContent, status);
  assert.equal(h.elements.btnDReview.disabled, true);
  assert.deepEqual(h.reviews, []);
  h.requests[1].resolve({ id: 'B' });
  await b;
  assert.deepEqual(h.reviews, [{ id: 'B' }]);
  assert.equal(h.elements.sendDErr.textContent, '');
  assert.equal(h.elements.btnDReview.disabled, false);
});

test('a timed-out popup review relinquishes ownership and ignores a late plan', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = popupHarness();
  const result = h.click();
  t.mock.timers.tick(150_000);
  await result;
  assert.equal(h.active(), null);
  assert.equal(h.elements.btnDReview.disabled, false);
  assert.match(h.elements.sendDErr.textContent, /Nothing has been sent/);
  h.requests[0].resolve({ id: 'late' });
  await flush();
  assert.deepEqual(h.reviews, []);
  assert.match(h.elements.sendDErr.textContent, /Nothing has been sent/);
});

for (const more of [false, true]) test(`sync aborts when wallet generation changes during a slice (more=${more})`, async () => {
  let generation = 1, calls = 0;
  await assert.rejects(slicedSync(async () => {
    calls++; generation++;
    return { result: { more } };
  }, {}, () => generation === 1), /wallet changed/);
  assert.equal(calls, 1);
});

test('sync aborts before dispatch when wallet generation already changed', async () => {
  await assert.rejects(slicedSync(() => assert.fail('must not dispatch'), {}, () => false), /wallet changed/);
});

for (const cap of [3, undefined]) test(`sync bounds endless continuations (maxSlices=${cap ?? 1000})`, async () => {
  let calls = 0;
  await assert.rejects(slicedSync(async () => {
    calls++; return { result: { more: true } };
  }, {}, () => true, cap), /maximum number of slices/);
  assert.equal(calls, cap ?? 1000);
});

test('sync can finish on its final allowed slice', async () => {
  let calls = 0;
  assert.deepEqual(await slicedSync(async () => ({ result: { more: ++calls < 3 } }), {}, () => true, 3),
    { result: { more: false } });
  assert.equal(calls, 3);
});
