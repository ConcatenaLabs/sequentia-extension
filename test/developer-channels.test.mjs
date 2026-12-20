import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { channelLines, renderChannels, resetChannels } from '../popup/channels.js';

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
test('user mode never builds channel content', () => {
  const root = new Node();
  root.children.push(new Node());
  renderChannels(root, { mode: 'user', joined: true }, {});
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
  unlocked = true; mode = 'user';
  await assert.rejects(fn({ command: 'channel_sync' }), /developer mode/);
  mode = 'developer';
  await assert.rejects(fn({ command: 'arbitrary' }), /Unknown/);
  for (const command of ['channel_sync', 'channel_fold', 'channel_exit', 'channel_code', 'channel_open', 'quote', 'participate']) await fn({ command });
  assert.equal(calls.length, 7);
  assert.ok(calls.every(c => c[2].person));
  leaves.runUser = async () => { throw {}; };
  await assert.rejects(fn({ command: 'channel_sync' }), /could not be completed/);
});
test('redraw retains inputs, busy guard, single code and channel exit steps', async () => {
  globalThis.document = { createElement: tag => new Node(tag) };
  globalThis.confirm = () => true;
  const root = new Node(); const calls = []; let release;
  const snapshot = { mode: 'developer', joined: true, status: { channels: [{ leaf_id: 'abc', coin_state: 'live' }] } };
  const options = { refresh: async () => {}, rpc: async (_, p) => {
    calls.push(p);
    if (p.command === 'channel_sync') await new Promise(r => { release = r; });
    return { code: 'code' + calls.length, steps: [{ kind: 'exit', txid: 'transaction', vsize: 123 }] };
  } };
  const draw = () => renderChannels(root, snapshot, options);
  const button = label => all(root).find(n => n.tag === 'button' && n.textContent === label);
  draw();
  const fields = all(root).filter(n => n.tag === 'input' || n.tag === 'textarea');
  fields.forEach((n, i) => { n.value = 'value' + i; n.oninput(); });
  const pending = button('Read').onclick(); draw();
  await button('Read').onclick(); assert.equal(calls.length, 1);
  assert.ok(button('Read').disabled);
  release(); await pending;
  assert.deepEqual(all(root).filter(n => n.tag === 'input' || n.tag === 'textarea').map(n => n.value), fields.map(n => n.value));
  await button('Payment code').onclick(); await button('Payment code').onclick(); draw();
  assert.equal(all(root).filter(n => n.readOnly).length, 1);
  await button('Exit').onclick(); draw();
  const row = all(root).find(n => n.className === 'leaf-channel');
  assert.ok(all(row).some(n => n.textContent === 'exit · transaction · 123 vB'));
  for (const route of ['any', 'channel', 'leaf']) {
    const select = all(root).find(n => n.tag === 'select'); select.value = route; select.onchange();
    draw(); await button('Send').onclick();
    assert.deepEqual(calls.at(-1), { command: 'send', args: { request: 'value3', asset: 'value4', amount: 'value5', route } });
  }
});
test('real host post-action round publishes channels before balance redraw', async () => {
  const source = readFileSync(new URL('../offscreen-leaves.js', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('async function afterRounds()'), source.indexOf("// Default mode's upkeep"));
  const S = {}; const AFTER = { started: 0, finished: 0, running: false, waiters: [{ need: 1, ok() {} }] };
  const channels = [{ leaf_id: 'updated', balance: '42' }];
  const call = async (_, { command }) => ({ result: command === 'channels' ? channels : [] });
  const readBody = source.slice(source.indexOf('async function readChannels('), source.indexOf('// ---- default mode:'));
  const readChannels = new Function('S', 'PASS', 'call', 'payableChannels', 'emit', readBody + '; return readChannels;')(S, 1, call, () => ({}), () => {});
  const run = new Function('S', 'AFTER', 'call', 'PASS', 'readChannels', 'reportBalance', 'inFlight', 'plan', body + '; return afterRounds;')(
    S, AFTER, call, 1, readChannels, async () => assert.deepEqual(S.channels, channels), () => false, () => {});
  await run();
  assert.equal(AFTER.finished, 1);
});
test('resetChannels and mode or join changes clear stale wallet state', async () => {
  globalThis.document = { createElement: tag => new Node(tag) };
  globalThis.confirm = () => true;
  const root = new Node();
  const snap = { mode: 'developer', joined: true, operator: 'opA', status: { channels: [{ leaf_id: 'abc', coin_state: 'live' }] } };
  const opts = { refresh: async () => {}, rpc: async (_, p) => ({ code: 'wallet-a-code', steps: [{ kind: 'exit', txid: 'txA', vsize: 111 }] }) };
  renderChannels(root, snap, opts);
  const input = all(root).find(n => n.tag === 'input'); input.value = 'secret-a'; input.oninput();
  await all(root).find(n => n.tag === 'button' && n.textContent === 'Payment code').onclick();
  await all(root).find(n => n.tag === 'button' && n.textContent === 'Exit').onclick();
  assert.ok(all(root).some(n => n.value === 'wallet-a-code'));
  assert.ok(all(root).some(n => n.textContent === 'exit · txA · 111 vB'));

  // Lock / unlock / wallet switch clears cached payment code, inputs and exit steps.
  resetChannels(root);
  assert.equal(root.hidden, true);
  renderChannels(root, snap, opts);
  assert.equal(all(root).filter(n => n.readOnly).length, 0);
  assert.equal(all(root).find(n => n.tag === 'input').value, '');
  assert.equal(all(root).some(n => n.textContent === 'exit · txA · 111 vB'), false);

  // Switching to user mode or leaving also clears cached state.
  await all(root).find(n => n.tag === 'button' && n.textContent === 'Payment code').onclick();
  assert.ok(all(root).some(n => n.value === 'wallet-a-code'));
  renderChannels(root, { mode: 'user', joined: true }, opts);
  renderChannels(root, snap, opts);
  assert.equal(all(root).filter(n => n.readOnly).length, 0);

  // Verify popup lifecycle hooks call resetChannels on lock, unlock, create, import, remove and auto-lock.
  const popup = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
  assert.ok((popup.match(/resetChannels\(\$\('leafChannels'\)\)/g) || []).length >= 6);
});
