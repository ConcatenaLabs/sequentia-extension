import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandDeadline, workerRefusal } from '../src/leaf-deadline.js';
import { createQueue } from '../src/leaf-queue.js';

test('exact conservative deadline tiers', () => {
  for (const command of ['balance', 'channels', 'receive', 'history', 'swap_read', 'order_read']) assert.equal(commandDeadline('run', { command }), 60_000);
  for (const op of ['exists', 'open']) assert.equal(commandDeadline(op), 120_000);
  for (const command of ['sync', 'deposits']) assert.equal(commandDeadline('run', { command }), 240_000);
  for (const command of ['send', 'offboard', 'board', 'swap_accept', 'restore', 'restore_history', 'channel_sync', 'unknown']) assert.equal(commandDeadline('run', { command }), 600_000);
});

test('read and write refusals stay plain and safe', async () => {
  const { plainRefusal } = await import('../src/leaf-profiles.js');
  const { userRefusal } = await import('../src/default-mode.js');
  for (const command of ['balance', 'send', 'unknown']) {
    const e = workerRefusal('run', { command });
    for (const map of [plainRefusal, userRefusal]) {
      const message = map({ ...e, message: 'internal failure' }).message;
      assert.equal(message, e.message);
      assert.doesNotMatch(message, /leaf wallet|command|deadline|worker|reopen|ask again/i);
      assert.match(message, command === 'balance' ? /^Nothing was sent:/ : /check your balance and history before trying again/);
    }
  }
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
