import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
test('tab delivery failure is caught when navigation removes the receiver', async () => {
  let caught = false;
  const context = {
    chrome: { tabs: {
      query: async () => [{ id: 1 }, {}],
      sendMessage: (id, msg) => {
        assert.equal(id, 1);
        assert.equal(msg.scope, 'dapp-event');
        return { catch: callback => { caught = true; callback(new Error('Receiving end does not exist')); } };
      },
    } },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('async function emitToTabs('), source.indexOf('async function emitToConnected(')), context);
  await context.emitToTabs('changed', {}, []);
  assert.ok(caught);
});
for (const name of ['seq-dapp', 'seq-ui']) test(`${name} navigation consumes disconnect lastError and preserves cleanup`, () => {
  let connect, disconnect, reads = 0, gone = 0, kicked = 0;
  const context = {
    chrome: { runtime: {
      id: 'extension',
      get lastError() { reads++; return { message: 'The tab was closed' }; },
      onConnect: { addListener: cb => { connect = cb; } },
    } },
    dappOriginFromSender: () => 'https://example.test',
    dappPorts: new Map(), uiPorts: 0,
    router: { originGone: () => { gone++; } },
    leaves: { tellInUse: async () => {} },
    bgTrades: { kick: () => { kicked++; } },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('chrome.runtime.onConnect.addListener('), source.indexOf('let uiPorts = 0;')), context);
  connect({ name, sender: { id: 'extension' }, onMessage: { addListener() {} }, onDisconnect: { addListener: cb => { disconnect = cb; } } });
  disconnect();
  assert.equal(reads, 1);
  assert.equal(context.dappPorts.size, 0);
  assert.equal(context.uiPorts, 0);
  assert.equal(name === 'seq-dapp' ? gone : kicked, 1);
});
