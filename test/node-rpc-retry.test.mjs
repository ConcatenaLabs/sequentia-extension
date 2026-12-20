import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installNodeRpcRetry, NETWORK_REFUSAL } from '../src/node-rpc-retry.js';
import { plainRefusal, NETWORK_UNKNOWN_REFUSAL, DECLINED_REFUSAL, FROZEN_REFUSAL, BOND_WORDS } from '../src/leaf-profiles.js';
function fixture(failures, url = 'https://private/node-rpc', async = false) {
  let calls = 0;
  const logs = [], pauses = [];
  const opens = [], attempts = [];
  class FakeXhr {
    status = 0;
    timeout = 0;
    open(...args) { opens.push(args); this.status = 0; this.requestHeaders = {}; }
    setRequestHeader(name, value) {
      name = name.toLowerCase();
      this.requestHeaders[name] = name in this.requestHeaders ? this.requestHeaders[name] + ', ' + value : value;
    }
    send() { attempts.push({ status: this.status, timeout: this.timeout, headers: { ...this.requestHeaders } }); calls++; if (calls <= failures) throw new Error('XMLHttpRequest https://private/node-rpc Failed to load'); this.status = 200; this.responseText = 'answer'; }
  }
  const scope = { XMLHttpRequest: FakeXhr };
  let time = 0;
  installNodeRpcRetry(scope, { now: () => time++, pause: ms => pauses.push(ms), log: e => logs.push(e) });
  const xhr = new scope.XMLHttpRequest();
  xhr.open('POST', url, async);
  return { xhr, logs, pauses, opens, attempts, calls: () => calls };
}
test('dropped read retries once and returns the answer', () => {
  const f = fixture(1);
  f.xhr.timeout = 1234;
  f.xhr.setRequestHeader('Content-Type', 'application/json');
  f.xhr.setRequestHeader('Authorization', 'Bearer test');
  f.xhr.send(JSON.stringify({ method: 'getrawtransaction' }));
  assert.equal(f.calls(), 2); assert.equal(f.xhr.responseText, 'answer');
  assert.deepEqual(f.pauses, [75]);
  assert.deepEqual(f.opens, Array(2).fill(['POST', 'https://private/node-rpc', false]));
  assert.deepEqual(f.attempts, Array(2).fill({ status: 0, timeout: 1234,
    headers: { 'content-type': 'application/json', authorization: 'Bearer test' } }));
  assert.equal(f.xhr.status, 200);
  assert.equal(f.xhr.timeout, 1234);
});
test('broadcasts, unknown methods and mixed batches never retry', () => {
  for (const body of [{ method: 'sendrawtransaction' }, { method: 'submitpackage' }, { method: 'unknown' }, [{ method: 'getblock' }, { method: 'sendrawtransaction' }]]) {
    const f = fixture(2); assert.throws(() => f.xhr.send(JSON.stringify(body)), /XMLHttpRequest/); assert.equal(f.calls(), 1);
  }
});
test('exhausted read logs status and elapsed time and gives plain refusal', () => {
  const f = fixture(2);
  assert.throws(() => f.xhr.send(JSON.stringify({ method: 'getblock' })), { message: NETWORK_REFUSAL });
  assert.deepEqual(f.logs, [{ attempt: 1, status: 0, elapsedMs: 1 }, { attempt: 2, status: 0, elapsedMs: 1 }]);
  const refusal = plainRefusal({ message: NETWORK_REFUSAL });
  assert.equal(refusal.message, NETWORK_REFUSAL);
  assert.doesNotMatch(refusal.message, /https?:|XMLHttpRequest|Failed to load/);
});

test('other URLs, async requests and non-JSON bodies fail closed', () => {
  for (const [url, async, body] of [
    ['https://private/node-rpc/hold', false, '{"method":"getblock"}'],
    ['https://private/v1/transfer', false, '{"method":"getblock"}'],
    ['https://private/node-rpc', true, '{"method":"getblock"}'],
    ['https://private/node-rpc', false, 'not JSON'],
  ]) {
    const f = fixture(2, url, async);
    assert.throws(() => f.xhr.send(body), /XMLHttpRequest/);
    assert.equal(f.calls(), 1);
    assert.equal(f.opens.length, 1);
    assert.deepEqual(f.pauses, []);
  }
});
test('ambiguous transport failures never claim nothing was sent or leak details', () => {
  for (const message of ['XMLHttpRequest https://private/node-rpc', 'Failed to load https://private', 'cannot reach the node']) {
    const refusal = plainRefusal(new Error(message));
    assert.equal(refusal.message, NETWORK_UNKNOWN_REFUSAL);
    assert.doesNotMatch(refusal.message, /Nothing was sent|https?:|XMLHttpRequest|Failed to load/i);
  }
  assert.equal(plainRefusal(new Error('cannot reach the node; nothing moved')).message, NETWORK_REFUSAL);
});
test('specific refusals take precedence over transport wording', () => {
  for (const [error, expected] of [
    [{ code: 'declined', message: 'XMLHttpRequest failed' }, DECLINED_REFUSAL],
    [{ code: 'frozen', message: 'Failed to load' }, FROZEN_REFUSAL],
    [{ message: 'bond: cannot reach the node' }, BOND_WORDS.refused],
  ]) assert.equal(plainRefusal(error).message, expected);
});
