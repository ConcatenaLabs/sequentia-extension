// The service worker sends nothing of the composer's for another wallet or unlocked session than
// the one it was opened for (src/leaves.js composerOp, chainFacts; sequentia-extension#207).
//   node --test test/composer-gate.test.mjs
import './helpers/chrome-stub.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composerOp, chainFacts } from '../src/leaves.js';
import { walletGeneration, invalidateWallet } from '../src/wallet-lifecycle.js';
import { walletTag, rememberWallet } from '../src/mode.js';
import { isWalletStopped } from '../src/wallet-stopped.js';

test('a wrong tag, a stale generation or a locked wallet is refused before anything is sent', async () => {
  const sent = [];
  chrome.runtime.sendMessage = async (m) => { if (m.scope === 'leaf') sent.push(m); };
  chrome.runtime.getContexts = async () => [{}];
  await chrome.storage.session.set({ 'ext.session.mnemonic': 'test phrase' });
  await rememberWallet('w1');
  const tag = await walletTag();
  assert.equal(tag, 'w1');
  const stale = walletGeneration();
  await invalidateWallet();
  const generation = walletGeneration();
  for (const w of [{ tag: 'another', generation }, { tag, generation: stale }, { generation }, {}]) {
    await assert.rejects(composerOp('bringIn', {}, w), isWalletStopped);
    await assert.rejects(chainFacts(w), isWalletStopped);
  }
  await chrome.storage.session.remove('ext.session.mnemonic');
  await assert.rejects(composerOp('release', {}, { tag, generation }), isWalletStopped);
  assert.equal(sent.length, 0);
});
