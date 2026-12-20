import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { channelLines, renderChannels } from '../popup/channels.js';

class Node {
  constructor(tag) { this.tag = tag; this.children = []; this.value = ''; this.classList = { toggle: (_, value) => { this.hidden = value; } }; }
  appendChild(n) { this.children.push(n); return n; }
  replaceChildren() { this.children = []; }
}
const all = n => [n, ...n.children.flatMap(all)];
test('channel formatting preserves exact atom amounts and states', () => {
  const text = channelLines({ asset: 'asset', leaf_id: 'leaf', balance: '9007199254740993', operator_side: '42', credit: '7', credit_not_folded: '3', coin_state: 'live', pending: true, state: { number: 9 } }).join('\n');
  for (const word of ['asset', 'leaf', '9007199254740993', '42', '7', '3', 'live', 'awaiting answer', 'State 9']) assert.ok(text.includes(word));
});
test('default mode never builds channel content', () => {
  const root = new Node();
  root.children.push(new Node());
  renderChannels(root, { mode: 'default', joined: true }, {});
  assert.equal(root.children.length, 0);
  assert.equal(root.hidden, true);
});
test('developer controls wire commands, quote confirmation, code copying and errors', async () => {
  globalThis.document = { createElement: tag => new Node(tag) };
  globalThis.confirm = () => true;
  const root = new Node(); const calls = [];
  renderChannels(root, { mode: 'developer', joined: true, status: { channels: [{ leaf_id: 'abc', coin_state: 'live', credit_not_folded: '1' }] } }, {
    rpc: async (method, p) => { calls.push({ method, ...p }); return { coins: [{ fee: '2' }], code: 'payment', state: 'exiting' }; },
    refresh: async () => {},
  });
  for (const label of ['Read', 'Fold', 'Exit', 'Close into a round', 'Payment code', 'Open in the next round'])
    await all(root).find(n => n.tag === 'button' && n.textContent === label).onclick();
  assert.deepEqual(calls.map(c => c.command), ['channel_sync', 'channel_fold', 'channel_exit', 'quote', 'participate', 'channel_code', 'channel_open']);
  assert.ok(calls.every(c => c.method === 'leaves.channel'));
  assert.deepEqual(calls[4].args.shown, [{ fee: '2' }]);
  assert.ok(all(root).some(n => n.textContent === 'Copy payment code'));
  globalThis.confirm = () => false;
  await all(root).find(n => n.textContent === 'Exit').onclick();
  assert.equal(calls.length, 7);
  renderChannels(root, { mode: 'developer', joined: true }, { rpc: async () => { throw Error('Operator unavailable'); }, refresh: async () => {} });
  await all(root).find(n => n.textContent === 'Payment code').onclick();
  assert.ok(all(root).some(n => n.textContent === 'Operator unavailable'));
});
test('internal RPC guards locked wallets, mode and command allowlist', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf("  'leaves.channel':"), source.indexOf("  'leaves.channels':"));
  let unlocked = false; let mode = 'developer'; const calls = [];
  const leaves = { mode: async () => mode, runUser: async (...args) => { calls.push(args); return 'ok'; } };
  const fn = new Function('sessionMnemonic', 'leaves', 'return ({' + body + '})["leaves.channel"];')(async () => unlocked, leaves);
  await assert.rejects(fn({ command: 'channel_sync' }), /Unlock/);
  unlocked = true; mode = 'default';
  await assert.rejects(fn({ command: 'channel_sync' }), /developer mode/);
  mode = 'developer';
  await assert.rejects(fn({ command: 'arbitrary' }), /Unknown/);
  for (const command of ['channel_sync', 'channel_fold', 'channel_exit', 'channel_code', 'channel_open', 'quote', 'participate']) await fn({ command });
  assert.equal(calls.length, 7);
  assert.ok(calls.every(c => c[2].person));
  leaves.runUser = async () => { throw {}; };
  await assert.rejects(fn({ command: 'channel_sync' }), /could not be completed/);
});
