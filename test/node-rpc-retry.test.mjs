import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installNodeRpcRetry, NETWORK_REFUSAL } from '../src/node-rpc-retry.js';
import { plainRefusal } from '../src/leaf-profiles.js';
function fixture(failures) {
  let calls = 0;
  const logs = [], pauses = [];
  class Xhr {
    status = 0;
    open() {}
    setRequestHeader() {}
    send() { calls++; if (calls <= failures) throw new Error('XMLHttpRequest https://private/node-rpc Failed to load'); this.status = 200; this.responseText = 'answer'; }
  }
  const scope = { XMLHttpRequest: Xhr };
  let time = 0;
  installNodeRpcRetry(scope, { now: () => time++, pause: ms => pauses.push(ms), log: e => logs.push(e) });
  const xhr = new scope.XMLHttpRequest();
  xhr.open('POST', 'https://private/node-rpc', false);
  return { xhr, logs, pauses, calls: () => calls };
}
test('dropped read retries once and returns the answer', () => {
  const f = fixture(1);
  f.xhr.send(JSON.stringify({ method: 'getrawtransaction' }));
  assert.equal(f.calls(), 2); assert.equal(f.xhr.responseText, 'answer');
  assert.deepEqual(f.pauses, [75]);
});
test('broadcasts, unknown methods and mixed batches never retry', () => {
  for (const body of [{ method: 'sendrawtransaction' }, { method: 'submitpackage' }, { method: 'unknown' }, [{ method: 'getblock' }, { method: 'sendrawtransaction' }]]) {
    const f = fixture(2); assert.throws(() => f.xhr.send(JSON.stringify(body))); assert.equal(f.calls(), 1);
  }
});
test('exhausted read logs status and elapsed time and gives plain refusal', () => {
  const f = fixture(2);
  assert.throws(() => f.xhr.send(JSON.stringify({ method: 'getblock' })), { message: NETWORK_REFUSAL });
  assert.deepEqual(f.logs, [{ attempt: 1, status: 0, elapsedMs: 1 }, { attempt: 2, status: 0, elapsedMs: 1 }]);
  const refusal = plainRefusal({ code: 'declined', message: 'cannot reach the node: XMLHttpRequest https://private Failed to load' });
  assert.equal(refusal.message, NETWORK_REFUSAL);
  assert.doesNotMatch(refusal.message, /https?:|XMLHttpRequest|Failed to load/);
});
