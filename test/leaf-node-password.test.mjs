import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { resetChromeStub } from './helpers/chrome-stub.mjs';
import {
  vaultExists, vaultCreate, vaultUnlock, vaultLock, vaultDestroy,
  sessionMnemonic, leafNodePassword, setLeafNodePassword,
} from '../src/vault.js';
import { rememberWallet } from '../src/mode.js';
import { walletGeneration } from '../src/wallet-lifecycle.js';
import * as leaves from '../src/leaves.js';

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const VAULT_PW = 'correct horse battery';
const TAG = 'a1b2c3d4';

function mockOffscreenHost({ openInitially = false } = {}) {
  let open = openInitially;
  const starts = [];
  const stops = [];
  chrome.runtime.getContexts = async () => [{}];
  chrome.runtime.sendMessage = async (msg) => {
    if (msg && msg.scope === 'oln') return { version: '0.0.0-test' };
    if (msg && msg.scope === 'leaf') {
      if (msg.op === 'status') return { ok: true, value: { open, tag: open ? TAG : null } };
      if (msg.op === 'start') {
        open = true;
        starts.push(structuredClone(msg.args));
        return { ok: true, value: { created: true, info: { result: { operator: 'op-pubkey-1' } } } };
      }
      if (msg.op === 'stop') {
        open = false;
        stops.push(true);
        return { ok: true, value: true };
      }
      if (msg.op === 'run' && msg.args.command === 'info') {
        return { ok: true, value: { result: { operator: 'op-pubkey-1' } } };
      }
      return { ok: true, value: {} };
    }
    return { ok: true };
  };
  return { starts, stops, setOpen(v) { open = v; } };
}

async function buildLegacyV1Vault(mnemonic, password) {
  const te = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const base = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(mnemonic));
  const b64 = (buf) => Buffer.from(new Uint8Array(buf)).toString('base64');
  return {
    v: 1, kdf: 'PBKDF2-SHA256', iter: 310000,
    salt: b64(salt), iv: b64(iv), ct: b64(ct),
  };
}

async function serializedLocal() {
  return JSON.stringify(await chrome.storage.local.get(null));
}

async function serializedSession() {
  return JSON.stringify(await chrome.storage.session.get(null));
}

beforeEach(() => {
  resetChromeStub();
  delete chrome.runtime.getContexts;
  delete chrome.runtime.sendMessage;
});

test('saving a custom node password never writes plaintext to chrome.storage.local', async () => {
  const nodePw = 'super-secret-rpc-pass-99';
  const host = mockOffscreenHost();
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);

  const writes = [];
  const origSet = chrome.storage.local.set;
  chrome.storage.local.set = async (obj) => {
    writes.push(JSON.stringify(obj));
    return origSet(obj);
  };
  try {
    await leaves.join({
      server: 'https://op.example',
      node_url: 'https://node.example:18443',
      node_user: 'rpcuser',
      node_password: nodePw,
    });
  } finally {
    chrome.storage.local.set = origSet;
  }

  assert.ok(writes.length > 0, 'join should persist vault and config');
  for (const w of writes) {
    assert.doesNotMatch(w, new RegExp(nodePw), 'no chrome.storage.local write may ever contain plaintext node password');
    assert.doesNotMatch(w, /node_password|nodePass/, 'no chrome.storage.local write may ever contain node_password keys');
  }

  const localJson = await serializedLocal();
  assert.doesNotMatch(localJson, new RegExp(nodePw), 'plaintext node password must never appear in chrome.storage.local');
  assert.doesNotMatch(localJson, /node_password|nodePass/, 'node password key must not be persisted in chrome.storage.local');

  const cfg = await leaves.config();
  assert.equal(cfg.server, 'https://op.example');
  assert.equal(cfg.node_url, 'https://node.example:18443');
  assert.equal(cfg.node_user, 'rpcuser');
  assert.equal(cfg.node_password, undefined);

  assert.equal(host.starts.length, 1);
  assert.equal(host.starts[0].nodePassword, nodePw);
  assert.equal(host.starts[0].config.node_password, nodePw);
  assert.equal(await leafNodePassword(TAG), nodePw);
  assert.equal(await leaves.hasNodePassword(), true);
});

test('lock -> unlock round-trip restores encrypted node password and passes it to leaf host', async () => {
  const nodePw = 'roundtrip-node-secret-42';
  const host = mockOffscreenHost();
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);

  await leaves.join({
    server: 'https://op.example',
    node_url: 'https://node.example:18443',
    node_user: 'alice',
    node_password: nodePw,
  });

  await vaultLock();
  host.setOpen(false);

  assert.equal(await sessionMnemonic(), null);
  assert.equal(await leafNodePassword(TAG), null);
  assert.equal(await leaves.hasNodePassword(), false);
  assert.doesNotMatch(await serializedSession(), new RegExp(nodePw), 'session must not hold node password while locked');
  assert.doesNotMatch(await serializedLocal(), new RegExp(nodePw), 'local storage must never hold plaintext node password');

  await vaultUnlock(VAULT_PW);
  assert.equal(await leafNodePassword(TAG), nodePw);
  assert.equal(await leaves.hasNodePassword(), true);

  await leaves.ensureRunning();
  assert.equal(host.starts.length, 2);
  assert.equal(host.starts[1].nodePassword, nodePw);
});

test('updating and clearing node password persists across fresh SW restart and lock/unlock with fresh IVs', async () => {
  const pw1 = 'initial-rpc-secret-1';
  const pw2 = 'rotated-rpc-secret-2';
  const host = mockOffscreenHost();
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);

  await leaves.join({
    server: 'https://op.example',
    node_url: 'https://node.example:18443',
    node_user: 'alice',
    node_password: pw1,
  });
  const iv1 = (await chrome.storage.local.get('ext.vault'))['ext.vault'].iv;

  // Genuine service-worker cold start in a brand-new Node process (fresh module graph,
  // including wallet-lifecycle.js walletReady, vault.js, leaves.js, mode.js).
  const snapshot = {
    local: await chrome.storage.local.get(null),
    session: await chrome.storage.session.get(null),
  };
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const script = `
    import assert from 'node:assert/strict';
    import './test/helpers/chrome-stub.mjs';
    const snap = JSON.parse(process.env.SNAP);
    await chrome.storage.local.set(snap.local);
    await chrome.storage.session.set(snap.session);
    const { walletReady } = await import('./src/wallet-lifecycle.js');
    await walletReady;
    const vault = await import('./src/vault.js');
    const leaves = await import('./src/leaves.js');
    let open = true;
    const starts = [];
    let stops = 0;
    chrome.runtime.getContexts = async () => [{}];
    chrome.runtime.sendMessage = async (msg) => {
      if (msg?.scope === 'oln') return { version: '0.0.0-test' };
      if (msg?.scope === 'leaf') {
        if (msg.op === 'status') return { ok: true, value: { open, tag: open ? ${JSON.stringify(TAG)} : null } };
        if (msg.op === 'stop') { open = false; stops++; return { ok: true, value: true }; }
        if (msg.op === 'start') { open = true; starts.push(msg.args.nodePassword); return { ok: true, value: { created: false, info: null } }; }
      }
      return { ok: true };
    };
    assert.equal(await vault.leafNodePassword(${JSON.stringify(TAG)}), ${JSON.stringify(pw1)});
    const res = await leaves.setNodePassword(${JSON.stringify(pw2)});
    assert.deepEqual(res, { hasNodePassword: true });
    assert.equal(stops, 1);
    assert.equal(starts[starts.length - 1], ${JSON.stringify(pw2)});
    const out = {
      local: await chrome.storage.local.get(null),
      session: await chrome.storage.session.get(null),
    };
    process.stdout.write(JSON.stringify(out));
  `;
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    env: { ...process.env, SNAP: JSON.stringify(snapshot) },
    encoding: 'utf8',
  });
  const afterSw = JSON.parse(raw);
  resetChromeStub();
  await chrome.storage.local.set(afterSw.local);
  await chrome.storage.session.set(afterSw.session);
  const host2 = mockOffscreenHost({ openInitially: false });

  const iv2 = (await chrome.storage.local.get('ext.vault'))['ext.vault'].iv;
  assert.notEqual(iv2, iv1, 're-encrypting the vault must use a fresh random IV');
  assert.doesNotMatch(await serializedLocal(), new RegExp(`${pw1}|${pw2}`));

  await vaultLock();
  await vaultUnlock(VAULT_PW);
  assert.equal(await leafNodePassword(TAG), pw2);
  await leaves.ensureRunning();
  assert.equal(host2.starts[host2.starts.length - 1].nodePassword, pw2);

  // Clear the password and verify persistence across lock/unlock.
  const cleared = await leaves.setNodePassword('');
  assert.deepEqual(cleared, { hasNodePassword: false });
  assert.equal(await leafNodePassword(TAG), null);
  assert.equal(host2.stops.length, 1);
  assert.equal(host2.starts[host2.starts.length - 1].nodePassword, undefined);

  await vaultLock();
  await vaultUnlock(VAULT_PW);
  assert.equal(await leafNodePassword(TAG), null);
  assert.equal(await leaves.hasNodePassword(), false);
  assert.equal(host.starts.length, 1);
});

test('public node join without password works cleanly and clears any stale password', async () => {
  const stalePw = 'stale-node-secret-99';
  const host = mockOffscreenHost();
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);

  // Seed a pre-existing password and confirm it is set.
  await setLeafNodePassword(TAG, stalePw);
  assert.equal(await leafNodePassword(TAG), stalePw);
  assert.equal(await leaves.hasNodePassword(), true);

  // Joining a public node without a password clears the stale password.
  await leaves.join({
    server: 'https://sequentiatestnet.com/arca',
    node_url: 'https://sequentiatestnet.com/node-rpc',
  });
  assert.equal(await leafNodePassword(TAG), null);
  assert.equal(await leaves.hasNodePassword(), false);
  assert.equal(host.starts[0].nodePassword, undefined);

  await vaultLock();
  host.setOpen(false);
  await vaultUnlock(VAULT_PW);
  assert.equal(await leafNodePassword(TAG), null);
  await leaves.ensureRunning();
  assert.equal(host.starts[1].nodePassword, undefined);
});

test('legacy v1 vault + plaintext ext.leaves.byWallet migrates on unlock and removes plaintext', async () => {
  const legacyPw = 'legacy-clear-password-77';
  const host = mockOffscreenHost();
  const v1 = await buildLegacyV1Vault(PHRASE, VAULT_PW);
  await chrome.storage.local.set({
    'ext.vault': v1,
    'ext.walletTag': TAG,
    'ext.leaves.byWallet': {
      [TAG]: {
        server: 'https://op.example',
        node_url: 'https://node.example:18443',
        node_user: 'bob',
        node_password: legacyPw,
      },
    },
  });

  // While locked, never expose the legacy plaintext password.
  const lockedCfg = await leaves.config();
  assert.equal(lockedCfg.server, 'https://op.example');
  assert.equal(lockedCfg.node_password, undefined);
  assert.equal(await leafNodePassword(TAG), null);
  assert.equal(await leaves.hasNodePassword(), false);

  // Wrong password must fail and preserve legacy data so unlock later still migrates it.
  await assert.rejects(() => vaultUnlock('wrong-password'), /wrong password/);
  assert.equal(await sessionMnemonic(), null);

  // Correct unlock migrates into encrypted vault and deletes plaintext from chrome.storage.local.
  assert.equal(await vaultUnlock(VAULT_PW), PHRASE);
  const localJson = await serializedLocal();
  assert.doesNotMatch(localJson, new RegExp(legacyPw), 'plaintext legacy password must be removed from chrome.storage.local on unlock');
  assert.doesNotMatch(localJson, /node_password|nodePass/);

  const savedVault = (await chrome.storage.local.get('ext.vault'))['ext.vault'];
  assert.equal(savedVault.v, 2);
  assert.equal(await leafNodePassword(TAG), legacyPw);

  // Survives subsequent lock -> unlock and reaches leaf host.
  await vaultLock();
  assert.equal(await leafNodePassword(TAG), null);
  await vaultUnlock(VAULT_PW);
  assert.equal(await leafNodePassword(TAG), legacyPw);
  await leaves.ensureRunning();
  assert.equal(host.starts[0].nodePassword, legacyPw);
});

test('legacy pre-byWallet ext.leaves migrates on unlock even before ext.walletTag is set', async () => {
  const legacyPw = 'ancient-pre-tag-pass-88';
  const host = mockOffscreenHost();
  const v1 = await buildLegacyV1Vault(PHRASE, VAULT_PW);
  await chrome.storage.local.set({
    'ext.vault': v1,
    'ext.leaves': {
      server: 'https://op.example',
      node_url: 'https://node.example:18443',
      node_password: legacyPw,
    },
  });

  await vaultUnlock(VAULT_PW);
  assert.doesNotMatch(await serializedLocal(), new RegExp(legacyPw), 'plaintext removed immediately on unlock');
  assert.doesNotMatch(await serializedLocal(), /node_password|nodePass/);

  // Once the wallet opens and records its tag, leaves.config promotes ext.leaves and claims the secret.
  await rememberWallet(TAG);
  const cfg = await leaves.config();
  assert.equal(cfg.server, 'https://op.example');
  assert.equal(cfg.node_password, undefined);
  assert.equal((await chrome.storage.local.get('ext.leaves'))['ext.leaves'], undefined);

  await vaultLock();
  await vaultUnlock(VAULT_PW);
  assert.equal(await leafNodePassword(TAG), legacyPw);
  await leaves.ensureRunning();
  assert.equal(host.starts[0].nodePassword, legacyPw);
});

test('vaultDestroy and leaves.unjoin wipe encrypted node passwords and any leftover plaintext', async () => {
  const nodePw = 'wipe-me-secret-55';
  mockOffscreenHost();
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);

  await leaves.join({
    server: 'https://op.example',
    node_url: 'https://node.example:18443',
    node_password: nodePw,
  });
  assert.equal(await leafNodePassword(TAG), nodePw);

  // Wrong password on destroy keeps vault and secret intact.
  await assert.rejects(() => vaultDestroy('wrong-pass'), /wrong password/);
  assert.equal(await vaultExists(), true);
  assert.equal(await leafNodePassword(TAG), nodePw);

  // Seed a leftover legacy plaintext password for another tag and ensure destroy strips it too.
  const leftoverPw = 'leftover-legacy-secret-77';
  const existing = (await chrome.storage.local.get('ext.leaves.byWallet'))['ext.leaves.byWallet'];
  await chrome.storage.local.set({
    'ext.leaves.byWallet': { ...existing, oldtag00: { server: 'https://old.example', node_password: leftoverPw } },
  });

  // Destroy wipes vault, session secrets, and any leftover legacy plaintext.
  await vaultDestroy(VAULT_PW);
  assert.equal(await vaultExists(), false);
  assert.equal(await sessionMnemonic(), null);
  assert.equal(await leafNodePassword(TAG), null);
  assert.doesNotMatch(await serializedLocal(), new RegExp(`${nodePw}|${leftoverPw}|node_password`));
  assert.doesNotMatch(await serializedSession(), new RegExp(nodePw));

  // Re-creating a vault starts clean with no leftover node password.
  await vaultCreate(PHRASE, VAULT_PW);
  assert.equal(await leafNodePassword(TAG), null);

  // Joining then unjoining removes the encrypted password from the vault as well.
  await leaves.join({
    server: 'https://op.example',
    node_url: 'https://node.example:18443',
    node_password: 'unjoin-secret-66',
  });
  assert.equal(await leafNodePassword(TAG), 'unjoin-secret-66');
  await leaves.unjoin();
  assert.equal(await leafNodePassword(TAG), null);
  await vaultLock();
  await vaultUnlock(VAULT_PW);
  assert.equal(await leafNodePassword(TAG), null);
});

test('stale generation after lock cannot persist a node password', async () => {
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);
  const oldGen = walletGeneration();
  await vaultLock();

  await assert.rejects(() => setLeafNodePassword(TAG, 'late-secret', { generation: oldGen }), /stopped|locked/i);
  assert.equal(await leafNodePassword(TAG), null);
  assert.doesNotMatch(await serializedLocal(), /late-secret/);
  assert.doesNotMatch(await serializedSession(), /late-secret/);
});

test('migration write failure during unlock does not lock the user out and retries cleanly', async () => {
  const legacyPw = 'retry-migration-secret-33';
  const v1 = await buildLegacyV1Vault(PHRASE, VAULT_PW);
  await chrome.storage.local.set({
    'ext.vault': v1,
    'ext.walletTag': TAG,
    'ext.leaves.byWallet': {
      [TAG]: { server: 'https://op.example', node_url: 'https://node.example', node_password: legacyPw },
    },
  });

  const origSet = chrome.storage.local.set;
  chrome.storage.local.set = async () => { throw new Error('quota exceeded'); };
  try {
    assert.equal(await vaultUnlock(VAULT_PW), PHRASE);
    assert.equal(await sessionMnemonic(), PHRASE);
  } finally {
    chrome.storage.local.set = origSet;
  }

  // Once storage recovers, reading leaves.config migrates the legacy password and strips plaintext.
  const cfg = await leaves.config();
  assert.equal(cfg.node_password, undefined);
  assert.doesNotMatch(await serializedLocal(), new RegExp(legacyPw));
  assert.equal(await leafNodePassword(TAG), legacyPw);

  await vaultLock();
  await vaultUnlock(VAULT_PW);
  assert.equal(await leafNodePassword(TAG), legacyPw);
});

test('setNodePassword reports an error if the active offscreen host fails to restart', async () => {
  mockOffscreenHost({ openInitially: true });
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);
  await leaves.join({ server: 'https://op.example', node_url: 'https://node.example', node_password: 'pw-old' });

  const prevSend = chrome.runtime.sendMessage;
  chrome.runtime.sendMessage = async (msg) => {
    if (msg && msg.scope === 'leaf' && msg.op === 'stop') return { ok: false, error: { kind: 'worker', message: 'host unreachable' } };
    return prevSend(msg);
  };
  await assert.rejects(() => leaves.setNodePassword('pw-new'), /host unreachable/);
  // Password itself was persisted encrypted in the vault.
  assert.equal(await leafNodePassword(TAG), 'pw-new');
  assert.doesNotMatch(await serializedLocal(), /pw-old|pw-new/);
});

test('concurrent vaultCreate followed by vaultLock ends locked', async () => {
  const createP = vaultCreate(PHRASE, VAULT_PW);
  const lockP = vaultLock();
  await Promise.all([createP, lockP]);
  assert.equal(await sessionMnemonic(), null);
  assert.equal(await leafNodePassword(TAG), null);
});

test('vaultDestroy propagates legacy plaintext cleanup failure and still clears session', async () => {
  const leftoverPw = 'destroy-cleanup-fail-pw';
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);
  await setLeafNodePassword(TAG, 'active-pw');
  await chrome.storage.local.set({
    'ext.leaves.byWallet': { [TAG]: { server: 'https://op.example', node_password: leftoverPw } },
  });

  const origSet = chrome.storage.local.set;
  chrome.storage.local.set = async () => { throw new Error('storage busy'); };
  try {
    await assert.rejects(() => vaultDestroy(VAULT_PW), /storage busy/);
  } finally {
    chrome.storage.local.set = origSet;
  }
  // Session is always cleared on destroy attempt, and vault stays until cleanup succeeds.
  assert.equal(await vaultExists(), true);
  assert.equal(await sessionMnemonic(), null);
  assert.equal(await leafNodePassword(TAG), null);
  assert.doesNotMatch(await serializedSession(), /active-pw/);

  // Retrying destroy once storage recovers strips the plaintext and removes the vault.
  await vaultDestroy(VAULT_PW);
  assert.equal(await vaultExists(), false);
  assert.doesNotMatch(await serializedLocal(), new RegExp(`${leftoverPw}|node_password`));
});

test('locking mid-join never commits password without config (atomic vault + config commit)', async () => {
  mockOffscreenHost();
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);

  const origSet = chrome.storage.local.set;
  let lockP = null;
  chrome.storage.local.set = async (obj) => {
    await origSet(obj);
    if (Object.prototype.hasOwnProperty.call(obj, 'ext.vault')) lockP = vaultLock();
  };
  try {
    await leaves.join({ server: 'https://op.example', node_url: 'https://node.example', node_password: 'atomic-pw' });
  } catch {
    // Either join completed atomically before lock or aborted before commit.
  } finally {
    chrome.storage.local.set = origSet;
  }
  if (lockP) await lockP;

  await vaultUnlock(VAULT_PW);
  const hasSecret = !!(await leafNodePassword(TAG));
  const hasCfg = !!(await leaves.config());
  assert.equal(hasSecret, hasCfg, 'encrypted node password and leaf config must commit atomically together');
});

test('leaves.unjoin refuses while locked and leaves both config and encrypted password intact', async () => {
  mockOffscreenHost();
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);
  await leaves.join({ server: 'https://op.example', node_url: 'https://node.example', node_password: 'locked-unjoin-pw' });

  await vaultLock();
  await assert.rejects(() => leaves.unjoin(), /locked|stopped/i);
  await vaultUnlock(VAULT_PW);
  assert.ok(await leaves.config());
  assert.equal(await leafNodePassword(TAG), 'locked-unjoin-pw');
});

test('leaves.unjoin propagates vault deletion failure instead of silently keeping encrypted password', async () => {
  mockOffscreenHost();
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);
  await leaves.join({ server: 'https://op.example', node_url: 'https://node.example', node_password: 'keep-or-delete' });

  const origSet = chrome.storage.local.set;
  chrome.storage.local.set = async (obj) => {
    if (Object.prototype.hasOwnProperty.call(obj, 'ext.vault')) throw new Error('vault write failed');
    return origSet(obj);
  };
  try {
    await assert.rejects(() => leaves.unjoin(), /vault write failed/);
  } finally {
    chrome.storage.local.set = origSet;
  }
  // Config was not dropped while the encrypted password remained.
  assert.ok(await leaves.config());
  assert.equal(await leafNodePassword(TAG), 'keep-or-delete');
});

test('partial migration failure after encrypted vault commit retries plaintext strip cleanly', async () => {
  const legacyPw = 'partial-migrate-pw-44';
  const v1 = await buildLegacyV1Vault(PHRASE, VAULT_PW);
  await chrome.storage.local.set({
    'ext.vault': v1,
    'ext.walletTag': TAG,
    'ext.leaves.byWallet': {
      [TAG]: { server: 'https://op.example', node_url: 'https://node.example', node_password: legacyPw },
    },
  });

  const origSet = chrome.storage.local.set;
  chrome.storage.local.set = async (obj) => {
    if (Object.prototype.hasOwnProperty.call(obj, 'ext.leaves.byWallet')) throw new Error('cleanup write failed');
    return origSet(obj);
  };
  try {
    assert.equal(await vaultUnlock(VAULT_PW), PHRASE);
  } finally {
    chrome.storage.local.set = origSet;
  }
  // Vault was upgraded and session holds the password despite plaintext cleanup failure.
  assert.equal((await chrome.storage.local.get('ext.vault'))['ext.vault'].v, 2);
  assert.equal(await leafNodePassword(TAG), legacyPw);

  // Subsequent unlock (or leaves.config) finishes stripping plaintext without losing the password.
  await vaultLock();
  await vaultUnlock(VAULT_PW);
  assert.doesNotMatch(await serializedLocal(), new RegExp(`${legacyPw}|node_password`));
  assert.equal(await leafNodePassword(TAG), legacyPw);
});

test('clearing a password strips any leftover legacy plaintext so unlock never resurrects it', async () => {
  const legacyPw = 'do-not-resurrect-pw';
  const v1 = await buildLegacyV1Vault(PHRASE, VAULT_PW);
  await chrome.storage.local.set({
    'ext.vault': v1,
    'ext.walletTag': TAG,
    'ext.leaves.byWallet': {
      [TAG]: { server: 'https://op.example', node_url: 'https://node.example', node_password: legacyPw },
    },
  });

  // Simulate migration write failing on unlock so plaintext remains in local storage.
  const origSet = chrome.storage.local.set;
  chrome.storage.local.set = async () => { throw new Error('quota exceeded'); };
  try {
    await vaultUnlock(VAULT_PW);
  } finally {
    chrome.storage.local.set = origSet;
  }

  // Now clear the password via setNodePassword(''); plaintext must be stripped in the same commit.
  await leaves.setNodePassword('');
  assert.equal(await leafNodePassword(TAG), null);
  assert.doesNotMatch(await serializedLocal(), new RegExp(`${legacyPw}|node_password`));

  await vaultLock();
  await vaultUnlock(VAULT_PW);
  assert.equal(await leafNodePassword(TAG), null);
});

test('unjoining after unlocking a legacy ext.leaves config does not resurrect the legacy operator', async () => {
  mockOffscreenHost();
  const v1 = await buildLegacyV1Vault(PHRASE, VAULT_PW);
  await chrome.storage.local.set({
    'ext.vault': v1,
    'ext.walletTag': TAG,
    'ext.leaves': {
      server: 'https://legacy-op.example',
      node_url: 'https://legacy-node.example',
      node_password: 'legacy-op-pw',
    },
  });

  await vaultUnlock(VAULT_PW);
  await leaves.unjoin();
  assert.equal(await leaves.config(), null);
  assert.equal(await leafNodePassword(TAG), null);
  await vaultLock();
  await vaultUnlock(VAULT_PW);
  assert.equal(await leaves.config(), null);
  assert.equal(await leafNodePassword(TAG), null);
});

test('generation rotation during durable delete still reconciles session secrets', async () => {
  const { invalidateWallet } = await import('../src/wallet-lifecycle.js');
  mockOffscreenHost();
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);
  await setLeafNodePassword(TAG, 'ephemeral-pw');
  assert.equal(await leafNodePassword(TAG), 'ephemeral-pw');

  const origSet = chrome.storage.local.set;
  chrome.storage.local.set = async (obj) => {
    await origSet(obj);
    if (Object.prototype.hasOwnProperty.call(obj, 'ext.vault')) invalidateWallet();
  };
  try {
    await assert.rejects(() => setLeafNodePassword(TAG, ''), /locked or changed/i);
  } finally {
    chrome.storage.local.set = origSet;
  }
  // Session secret cache must reflect the already-committed deletion, not the stale password.
  assert.equal(await leafNodePassword(TAG), null);
});

test('leafNodePassword reconciles stale session secrets when ext.vault IV moved ahead', async () => {
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);
  await setLeafNodePassword(TAG, 'stale-session-pw');
  assert.equal(await leafNodePassword(TAG), 'stale-session-pw');

  // Snapshot stale session (old IV + old secret), then clear the password in ext.vault.
  const staleSession = await chrome.storage.session.get(null);
  await setLeafNodePassword(TAG, '');
  assert.equal(await leafNodePassword(TAG), null);

  // Simulate a SW crash between local.set(ext.vault) and session.set(ext.session.secrets).
  await chrome.storage.session.set(staleSession);
  assert.equal(await leafNodePassword(TAG), null, 'IV mismatch must reconcile session from ext.vault');
});

test('clearing password without vaultKey rejects while legacy plaintext remains in local storage', async () => {
  const v1 = await buildLegacyV1Vault(PHRASE, VAULT_PW);
  await chrome.storage.local.set({
    'ext.vault': v1,
    'ext.walletTag': TAG,
    'ext.leaves.byWallet': {
      [TAG]: { server: 'https://op.example', node_url: 'https://node.example', node_password: 'stuck-legacy-pw' },
    },
  });
  await chrome.storage.session.set({ 'ext.session.mnemonic': PHRASE });

  await assert.rejects(() => leaves.setNodePassword(''), /lock and unlock/i);
});

test('stale config() migration never overwrites a concurrent public-node join', async () => {
  mockOffscreenHost();
  const v1 = await buildLegacyV1Vault(PHRASE, VAULT_PW);
  await chrome.storage.local.set({
    'ext.vault': v1,
    'ext.walletTag': TAG,
    'ext.leaves.byWallet': {
      [TAG]: { server: 'https://old.example', node_url: 'https://old-node.example', node_password: 'old-pw' },
    },
  });
  // Unlock with migration write deferred so legacy entry remains temporarily.
  const origSet = chrome.storage.local.set;
  chrome.storage.local.set = async () => { throw new Error('quota'); };
  try { await vaultUnlock(VAULT_PW); } finally { chrome.storage.local.set = origSet; }

  // Run join(public node) and config() concurrently; public node join must win cleanly.
  await Promise.all([
    leaves.join({ server: 'https://public.example', node_url: 'https://public-node.example' }),
    leaves.config(),
  ]);
  const cfg = await leaves.config();
  assert.equal(cfg.server, 'https://public.example');
  assert.equal(cfg.node_url, 'https://public-node.example');
  assert.equal(await leafNodePassword(TAG), null);
  assert.doesNotMatch(await serializedLocal(), /old-pw|node_password/);
});

test('IV reconciliation in leafNodePassword never repopulates session after concurrent vaultLock', async () => {
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);
  await setLeafNodePassword(TAG, 'lock-race-pw');
  await chrome.storage.session.remove('ext.session.secretsIv');

  const origGet = chrome.storage.session.get;
  let mnemonicReads = 0;
  let lockP = null;
  chrome.storage.session.get = async (k) => {
    const out = await origGet(k);
    if (k === 'ext.session.mnemonic' && ++mnemonicReads === 1) {
      lockP = vaultLock();
    }
    return out;
  };
  let readVal;
  try {
    readVal = await leafNodePassword(TAG);
    if (lockP) await lockP;
  } finally {
    chrome.storage.session.get = origGet;
  }
  assert.equal(readVal, null);
  assert.equal(await sessionMnemonic(), null);
  assert.doesNotMatch(await serializedSession(), /lock-race-pw|ext\.session\.secrets/);
});

test('vaultDestroy preserves retryability if session.remove fails and never leaks secret once vault is gone', async () => {
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);
  await setLeafNodePassword(TAG, 'destroy-session-fail-pw');

  const origRemove = chrome.storage.session.remove;
  chrome.storage.session.remove = async () => { throw new Error('remove failed'); };
  try {
    await assert.rejects(() => vaultDestroy(VAULT_PW), /remove failed/);
  } finally {
    chrome.storage.session.remove = origRemove;
  }
  // Vault remained so destroy can be retried cleanly.
  assert.equal(await vaultExists(), true);
  await vaultDestroy(VAULT_PW);
  assert.equal(await vaultExists(), false);
  assert.equal(await leafNodePassword(TAG), null);
});

test('setNodePassword stops active host if session cache fails after durable password clear', async () => {
  const host = mockOffscreenHost({ openInitially: true });
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);
  await leaves.join({ server: 'https://op.example', node_url: 'https://node.example', node_password: 'old-host-pw' });

  const origSessionSet = chrome.storage.session.set;
  chrome.storage.session.set = async (patch) => {
    if (Object.prototype.hasOwnProperty.call(patch, 'ext.session.secrets')) throw new Error('session write error');
    return origSessionSet(patch);
  };
  try {
    await assert.rejects(() => leaves.setNodePassword(''), /session write error/);
  } finally {
    chrome.storage.session.set = origSessionSet;
  }
  assert.equal(await leafNodePassword(TAG), null);
  assert.ok(host.stops.length >= 1, 'active host must be stopped after durable password clear');
});

test('setNodePassword propagates offscreen context lookup errors and invalidates/stops the active host', async () => {
  const host = mockOffscreenHost({ openInitially: true });
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);
  await leaves.join({ server: 'https://op.example', node_url: 'https://node.example', node_password: 'ctx-pw' });
  const genBefore = walletGeneration();

  chrome.runtime.getContexts = async () => { throw new Error('context lookup failed'); };
  await assert.rejects(() => leaves.setNodePassword(''), /context lookup failed/);
  assert.notEqual(walletGeneration(), genBefore, 'generation must rotate so ensureRunning cannot reuse old host');
  assert.ok(host.stops.length >= 1, 'stop must be sent even when context lookup fails');
});

test('leaves.unjoin stops active host even if session reconciliation fails after durable unjoin', async () => {
  const host = mockOffscreenHost({ openInitially: true });
  await vaultCreate(PHRASE, VAULT_PW);
  await rememberWallet(TAG);
  await leaves.join({ server: 'https://op.example', node_url: 'https://node.example', node_password: 'unjoin-session-pw' });

  const origSessionSet = chrome.storage.session.set;
  chrome.storage.session.set = async (patch) => {
    if (Object.prototype.hasOwnProperty.call(patch, 'ext.session.secrets')) throw new Error('session write failed');
    return origSessionSet(patch);
  };
  try {
    await assert.rejects(() => leaves.unjoin(), /session write failed/);
  } finally {
    chrome.storage.session.set = origSessionSet;
  }
  assert.equal(await leaves.config(), null);
  assert.equal(await leafNodePassword(TAG), null);
  assert.ok(host.stops.length >= 1, 'active host must be stopped after durable unjoin');
});
