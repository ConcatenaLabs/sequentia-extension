import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { uiRequest, keepPopupConnected } from '../src/ui-message.js';

test('missing popup receiver consumes callback lastError before Chrome checks it', async () => {
  let read = false, active = false;
  const runtime = {
    get lastError() { assert.ok(active); read = true; return { message: 'Could not establish connection. Receiving end does not exist.' }; },
    sendMessage(message, callback) {
      assert.equal(message.scope, 'ui');
      active = true;
      callback();
      active = false;
      assert.ok(read, 'Chrome would report unchecked lastError here');
    },
  };
  await assert.rejects(uiRequest(runtime, 'state'), /Receiving end does not exist/);
});

test('RPC handles successful responses, application errors and synchronous send failures', async () => {
  assert.equal(await uiRequest({ sendMessage: (_, cb) => cb({ ok: true, result: 7 }) }, 'state'), 7);
  await assert.rejects(uiRequest({ sendMessage: (_, cb) => cb({ error: 'locked' }) }, 'state'), /locked/);
  await assert.rejects(uiRequest({ sendMessage: () => { throw Error('disconnected'); } }, 'state'), /disconnected/);
});

test('early popup port disconnect also consumes lastError', () => {
  let disconnect, reads = 0;
  const runtime = {
    get lastError() { reads++; return { message: 'Receiving end does not exist.' }; },
    connect: () => ({ onDisconnect: { addListener: cb => { disconnect = cb; } } }),
  };
  keepPopupConnected(runtime);
  disconnect();
  assert.equal(reads, 1);
  const popup = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
  assert.doesNotMatch(popup, /chrome\.runtime\.(sendMessage|connect)\(/, 'all popup messages and ports use the checked helpers');
  assert.match(popup, /boot\(\)\.catch\(/);
});
