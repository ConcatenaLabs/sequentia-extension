import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  await pause();
  assert.match(lines.at(-1), /earlier step/);
  try { await w.run(failure ? Promise.reject(new Error('no')) : Promise.resolve({})); } catch {}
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
