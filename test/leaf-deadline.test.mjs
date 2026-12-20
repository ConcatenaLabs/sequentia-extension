import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandDeadline } from '../src/leaf-deadline.js';
import { createQueue } from '../src/leaf-queue.js';

test('blocking steps have distinct bounded deadlines', () => {
  assert.equal(commandDeadline('run', { command: 'balance' }), 30_000);
  assert.equal(commandDeadline('open'), 60_000);
  assert.equal(commandDeadline('run', { command: 'sync' }), 60_000);
  assert.equal(commandDeadline('run', { command: 'restore' }), 180_000);
});

test('deadline releases the queue and logs both ends without request values', async () => {
  const logs = [];
  let hung = true;
  const q = createQueue({
    send: () => hung ? new Promise(() => {}) : Promise.resolve('reopened'),
    hungAfter: () => 5,
    onCommand: e => logs.push(e),
    onHung: () => { hung = false; q.failAll({ kind: 'worker', message: 'deadline exceeded' }); },
  });
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(q.call('open', { mnemonic: 'SECRET', nodePassword: 'PASSWORD' }), /./);
    assert.equal(await q.call('run', { command: 'balance' }), 'reopened');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(logs.map(e => [e.phase, e.command]), [['start', 'open'], ['end', 'open'], ['start', 'balance'], ['end', 'balance']]);
    assert.ok(logs.every(e => Number.isFinite(e.ms)));
    assert.doesNotMatch(JSON.stringify(logs), /SECRET|PASSWORD/);
  } finally { clearTimeout(keepAlive); }
});
