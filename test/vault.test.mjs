import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resetChromeStub } from './helpers/chrome-stub.mjs';
import { vaultExists, vaultCreate, vaultUnlock, vaultLock, sessionMnemonic, vaultDestroy } from '../src/vault.js';

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

beforeEach(() => resetChromeStub());

test('create -> lock -> unlock round-trip', async () => {
  assert.equal(await vaultExists(), false);
  await vaultCreate(PHRASE, 'correct horse battery');
  assert.equal(await vaultExists(), true);
  assert.equal(await sessionMnemonic(), PHRASE);

  await vaultLock();
  assert.equal(await sessionMnemonic(), null);

  const back = await vaultUnlock('correct horse battery');
  assert.equal(back, PHRASE);
  assert.equal(await sessionMnemonic(), PHRASE);
});

test('wrong password fails, session stays locked', async () => {
  await vaultCreate(PHRASE, 'correct horse battery');
  await vaultLock();
  await assert.rejects(() => vaultUnlock('wrong'), /wrong password/);
  assert.equal(await sessionMnemonic(), null);
});

test('normalizes whitespace in the phrase', async () => {
  await vaultCreate('  abandon   abandon\tabandon abandon abandon abandon abandon abandon abandon abandon abandon about ', 'password123');
  assert.equal(await sessionMnemonic(), PHRASE);
});

test('short password rejected', async () => {
  await assert.rejects(() => vaultCreate(PHRASE, 'short'), /at least 8/);
});

test('destroy requires the password and wipes everything', async () => {
  await vaultCreate(PHRASE, 'correct horse battery');
  await assert.rejects(() => vaultDestroy('nope'), /wrong password/);
  await vaultDestroy('correct horse battery');
  assert.equal(await vaultExists(), false);
  assert.equal(await sessionMnemonic(), null);
});

test('revealing the unlocked phrase preserves generation and running workers', async () => {
  const { walletGeneration, walletReady } = await import('../src/wallet-lifecycle.js');
  await walletReady;
  await vaultCreate(PHRASE, 'password123');
  const generation = walletGeneration();
  const previous = chrome.runtime.sendMessage;
  let stops = 0;
  chrome.runtime.sendMessage = async msg => { if (msg.scope === 'wallet-lifecycle') stops++; };
  try {
    assert.equal(await vaultUnlock('password123'), PHRASE);
    assert.equal(walletGeneration(), generation);
    assert.equal(stops, 0);
  } finally { chrome.runtime.sendMessage = previous; }
});

test('worker wake restores the unlocked generation and lock persists its replacement', async () => {
  await vaultCreate(PHRASE, 'password123');
  const { walletGeneration } = await import('../src/wallet-lifecycle.js');
  const generation = walletGeneration();
  const fresh = await import('../src/wallet-lifecycle.js?wake=' + crypto.randomUUID());
  await fresh.walletReady;
  assert.equal(fresh.walletGeneration(), generation);
  await vaultLock();
  const kept = await chrome.storage.session.get('ext.walletGeneration');
  assert.equal(kept['ext.walletGeneration'], walletGeneration());
  assert.notEqual(walletGeneration(), generation);
});
