import { beginWalletChange, endWalletChange, walletGeneration, walletGuard } from './wallet-lifecycle.js';
import { walletStopped } from './wallet-stopped.js';
// Encrypted mnemonic + secret vault and lock state.
//
// The web wallet stores the phrase and leaf node password in plaintext
// localStorage; the extension does not. Both the mnemonic and per-wallet
// secrets (such as the leaf wallet's node RPC password) are encrypted together
// with AES-256-GCM under a key derived from the user's password
// (PBKDF2-SHA256, 310k iterations) and stored in chrome.storage.local. While
// unlocked, the plaintext phrase, decrypted secrets, and derived AES-GCM key
// live only in chrome.storage.session (memory-backed, extension-context-only,
// cleared when the browser exits), so the ephemeral service worker can restart
// and persist updated secrets without re-prompting. Locking clears session
// storage.

import { stGet, stSet, stDel } from './util.js';
import { AUTOLOCK_MINUTES_DEFAULT } from './config.js';

const VAULT_KEY = 'ext.vault';
const SESSION_KEY = 'ext.session.mnemonic';
const SESSION_VAULT_KEY = 'ext.session.vaultKey';
const SESSION_SECRETS_KEY = 'ext.session.secrets';
const SESSION_SECRETS_IV_KEY = 'ext.session.secretsIv';
const LEGACY_LEAF_CONFIG_KEY = 'ext.leaves';
const LEAF_CONFIGS_KEY = 'ext.leaves.byWallet';
const WALLET_TAG_KEY = 'ext.walletTag';
const PBKDF2_ITER = 310000;

const te = new TextEncoder();
const td = new TextDecoder();

function b64(bytes) {
  const arr = new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s);
}
function unb64(s) { return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); }

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeSecrets(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  if (raw.leafNodePasswords && typeof raw.leafNodePasswords === 'object') {
    const map = {};
    for (const [k, val] of Object.entries(raw.leafNodePasswords)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (typeof val === 'string' && val.length > 0) map[k] = val;
    }
    if (Object.keys(map).length) out.leafNodePasswords = map;
  }
  if (typeof raw.legacyLeafNodePassword === 'string' && raw.legacyLeafNodePassword.length > 0) {
    out.legacyLeafNodePassword = raw.legacyLeafNodePassword;
  }
  return out;
}

function hasPlaintextLeafPassword(obj) {
  return !!(obj && typeof obj === 'object' && (
    Object.prototype.hasOwnProperty.call(obj, 'node_password') ||
    Object.prototype.hasOwnProperty.call(obj, 'nodePass')
  ));
}

function readPlaintextLeafPassword(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const v = obj.node_password ?? obj.nodePass;
  return typeof v === 'string' ? v : '';
}

function stripPlaintextLeafPassword(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const { node_password: _p1, nodePass: _p2, ...rest } = obj;
  return rest;
}

async function deriveKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  );
}

async function exportKeyB64(key) {
  return b64(await crypto.subtle.exportKey('raw', key));
}

async function importKeyB64(keyB64) {
  return crypto.subtle.importKey('raw', unb64(keyB64), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptVaultRecord(key, { salt, iter = PBKDF2_ITER, kdf = 'PBKDF2-SHA256' }, mnemonic, secrets) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = JSON.stringify({ mnemonic, secrets: normalizeSecrets(secrets) });
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(payload));
  return {
    v: 2, kdf, iter,
    salt: typeof salt === 'string' ? salt : b64(salt),
    iv: b64(iv),
    ct: b64(ct),
  };
}

async function decryptVaultWithKey(v, key) {
  let pt;
  try {
    pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(v.iv) }, key, unb64(v.ct));
  } catch {
    throw new Error('wrong password');
  }
  const text = td.decode(pt);
  const ver = v.v || 1;
  if (ver === 1) return { mnemonic: text, secrets: {} };
  if (ver === 2) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new Error('corrupt vault'); }
    if (!parsed || typeof parsed.mnemonic !== 'string') throw new Error('corrupt vault');
    return { mnemonic: parsed.mnemonic, secrets: normalizeSecrets(parsed.secrets) };
  }
  throw new Error('unsupported vault version');
}

// Serialize all vault storage mutations so concurrent updates, migrations,
// lock, create, and destroy never race or clobber one another.
let vaultOp = Promise.resolve();
function serializeVault(fn) {
  const next = vaultOp.catch(() => {}).then(fn);
  vaultOp = next.catch(() => {});
  return next;
}

async function writeSession(phrase, keyB64, secrets, vaultIv = null) {
  const norm = normalizeSecrets(secrets);
  const patch = {
    [SESSION_KEY]: phrase,
    [SESSION_VAULT_KEY]: keyB64,
    [SESSION_SECRETS_KEY]: norm,
    [SESSION_SECRETS_IV_KEY]: vaultIv || null,
  };
  if (phrase !== await sessionMnemonic()) {
    beginWalletChange();
    try {
      await chrome.storage.session.set(patch);
    } finally {
      await endWalletChange();
    }
  } else {
    await chrome.storage.session.set(patch);
  }
}

async function clearSession() {
  await chrome.storage.session.remove([SESSION_KEY, SESSION_VAULT_KEY, SESSION_SECRETS_KEY, SESSION_SECRETS_IV_KEY]);
}

// One-time migration: move any pre-existing plaintext node_password from
// chrome.storage.local leaf configs into the encrypted vault, then remove the
// plaintext fields. Writes the encrypted vault first so a crash never loses it.
async function migrateLegacyLeafPasswords(v, key, mnemonic, secrets) {
  const next = normalizeSecrets(secrets);
  const all = await stGet('local', LEAF_CONFIGS_KEY);
  const legacy = await stGet('local', LEGACY_LEAF_CONFIG_KEY);
  let vaultDirty = false;
  let byWalletDirty = false;
  let legacyDirty = false;

  let cleanedAll = all;
  if (all && typeof all === 'object') {
    cleanedAll = { ...all };
    for (const [tag, cfg] of Object.entries(all)) {
      if (FORBIDDEN_KEYS.has(tag) || !hasPlaintextLeafPassword(cfg)) continue;
      const pw = readPlaintextLeafPassword(cfg);
      if (pw) {
        if (!next.leafNodePasswords) next.leafNodePasswords = {};
        if (!next.leafNodePasswords[tag]) {
          next.leafNodePasswords[tag] = pw;
          vaultDirty = true;
        }
      }
      cleanedAll[tag] = stripPlaintextLeafPassword(cfg);
      byWalletDirty = true;
    }
  }

  let cleanedLegacy = legacy;
  if (hasPlaintextLeafPassword(legacy)) {
    const pw = readPlaintextLeafPassword(legacy);
    if (pw) {
      const tag = await stGet('local', WALLET_TAG_KEY);
      const hasTagCfg = !!(tag && all && typeof all === 'object' && all[tag]);
      if (tag && !FORBIDDEN_KEYS.has(tag) && !hasTagCfg) {
        if (!next.leafNodePasswords) next.leafNodePasswords = {};
        if (!next.leafNodePasswords[tag]) {
          next.leafNodePasswords[tag] = pw;
          vaultDirty = true;
        }
      } else if (!tag && !next.legacyLeafNodePassword) {
        next.legacyLeafNodePassword = pw;
        vaultDirty = true;
      }
    }
    cleanedLegacy = stripPlaintextLeafPassword(legacy);
    legacyDirty = true;
  }

  let activeIv = v.iv || null;
  if (vaultDirty) {
    const updated = await encryptVaultRecord(key, {
      salt: v.salt,
      iter: v.iter || PBKDF2_ITER,
      kdf: v.kdf || 'PBKDF2-SHA256',
    }, mnemonic, next);
    await stSet('local', VAULT_KEY, updated);
    activeIv = updated.iv;
  }
  const result = normalizeSecrets(next);
  try {
    if (byWalletDirty) await stSet('local', LEAF_CONFIGS_KEY, cleanedAll);
    if (legacyDirty) await stSet('local', LEGACY_LEAF_CONFIG_KEY, cleanedLegacy);
  } catch (e) {
    console.warn('[vault] legacy leaf password cleanup deferred:', (e && e.message) || e);
  }
  return { secrets: result, iv: activeIv };
}

async function stripPlaintextLeafPasswords() {
  const all = await stGet('local', LEAF_CONFIGS_KEY);
  if (all && typeof all === 'object') {
    let dirty = false;
    const cleaned = { ...all };
    for (const [tag, cfg] of Object.entries(all)) {
      if (!hasPlaintextLeafPassword(cfg)) continue;
      cleaned[tag] = stripPlaintextLeafPassword(cfg);
      dirty = true;
    }
    if (dirty) await stSet('local', LEAF_CONFIGS_KEY, cleaned);
  }
  const legacy = await stGet('local', LEGACY_LEAF_CONFIG_KEY);
  if (hasPlaintextLeafPassword(legacy)) {
    await stSet('local', LEGACY_LEAF_CONFIG_KEY, stripPlaintextLeafPassword(legacy));
  }
}

export async function vaultExists() {
  return !!(await stGet('local', VAULT_KEY));
}

// Create (or replace) the vault from a validated mnemonic + password, and leave
// the wallet unlocked. Caller validates the mnemonic (wasm Mnemonic) first.
export async function vaultCreate(mnemonic, password) {
  if (!password || password.length < 8) throw new Error('choose a password of at least 8 characters');
  const phrase = mnemonic.trim().replace(/\s+/g, ' ');
  return serializeVault(async () => {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await deriveKey(password, salt, PBKDF2_ITER);
    const keyB64 = await exportKeyB64(key);
    const record = await encryptVaultRecord(key, { salt, iter: PBKDF2_ITER }, phrase, {});
    await stSet('local', VAULT_KEY, record);
    await writeSession(phrase, keyB64, {}, record.iv);
    return phrase;
  });
}

// Decrypt with the password; on success the phrase, derived key, and secrets
// are cached in session storage, and any legacy plaintext leaf node passwords
// in chrome.storage.local are migrated into the encrypted vault.
export async function vaultUnlock(password) {
  return serializeVault(async () => {
    const v = await stGet('local', VAULT_KEY);
    if (!v) throw new Error('no wallet exists yet');
    const key = await deriveKey(password, unb64(v.salt), v.iter || PBKDF2_ITER);
    const { mnemonic: phrase, secrets } = await decryptVaultWithKey(v, key);
    const keyB64 = await exportKeyB64(key);
    let activeSecrets = secrets;
    let activeIv = v.iv || null;
    try {
      const migrated = await migrateLegacyLeafPasswords(v, key, phrase, secrets);
      activeSecrets = migrated.secrets;
      activeIv = migrated.iv;
    } catch (e) {
      // Never block unlocking a valid wallet if migration write fails (e.g. quota);
      // original storage stays intact and migration retries on next access/unlock.
      console.warn('[vault] legacy leaf password migration deferred:', (e && e.message) || e);
    }
    await writeSession(phrase, keyB64, activeSecrets, activeIv);
    return phrase;
  });
}

// The unlocked phrase, or null when locked. Never throws.
export async function sessionMnemonic() {
  try { return await stGet('session', SESSION_KEY); } catch { return null; }
}

// The unlocked wallet's leaf node password from session storage (reconciled
// against ext.vault's IV if a prior commit was interrupted before session
// update), or null when locked or unset. Never reads plaintext from local storage.
export async function leafNodePassword(tag) {
  try {
    const phrase = await sessionMnemonic();
    if (!phrase) return null;
    const v = await stGet('local', VAULT_KEY);
    const sessionIv = await stGet('session', SESSION_SECRETS_IV_KEY);
    // If session secrets came from an encrypted vault that has since been destroyed, never return them.
    if (sessionIv && !v) return null;
    let secrets = await stGet('session', SESSION_SECRETS_KEY);
    if (v && v.iv && sessionIv !== v.iv) {
      secrets = await serializeVault(async () => {
        const curPhrase = await sessionMnemonic();
        if (!curPhrase || curPhrase !== phrase) return null;
        const curV = await stGet('local', VAULT_KEY);
        if (!curV) return null;
        const curIv = await stGet('session', SESSION_SECRETS_IV_KEY);
        if (curIv === curV.iv) return await stGet('session', SESSION_SECRETS_KEY);
        const keyB64 = await stGet('session', SESSION_VAULT_KEY);
        if (!keyB64) return null;
        const key = await importKeyB64(keyB64);
        const dec = await decryptVaultWithKey(curV, key);
        if (dec.mnemonic !== curPhrase) return null;
        await reconcileSessionSecrets(curPhrase, dec.secrets, curV.iv).catch(() => {});
        return dec.secrets;
      });
    }
    if (!secrets || typeof secrets !== 'object') return null;
    if (tag && !FORBIDDEN_KEYS.has(tag) && secrets.leafNodePasswords &&
        typeof secrets.leafNodePasswords[tag] === 'string' && secrets.leafNodePasswords[tag]) {
      return secrets.leafNodePasswords[tag];
    }
    if (typeof secrets.legacyLeafNodePassword === 'string' && secrets.legacyLeafNodePassword) {
      return secrets.legacyLeafNodePassword;
    }
    return null;
  } catch {
    return null;
  }
}

// Helper: migrate and strip any leftover legacy plaintext passwords from
// ext.leaves.byWallet and ext.leaves into `secrets` (mutating `secrets` in
// place), returning any cleaned local storage entries to write atomically.
async function collectPlaintextCleanup(secrets, { skipTag = null } = {}) {
  const patch = {};
  let vaultDirty = false;
  const all = await stGet('local', LEAF_CONFIGS_KEY);
  if (all && typeof all === 'object') {
    let dirty = false;
    const cleaned = { ...all };
    for (const [k, entry] of Object.entries(all)) {
      if (FORBIDDEN_KEYS.has(k) || !hasPlaintextLeafPassword(entry)) continue;
      if (k !== skipTag) {
        const pw = readPlaintextLeafPassword(entry);
        if (pw) {
          if (!secrets.leafNodePasswords) secrets.leafNodePasswords = {};
          if (!secrets.leafNodePasswords[k]) {
            secrets.leafNodePasswords[k] = pw;
            vaultDirty = true;
          }
        }
      }
      cleaned[k] = stripPlaintextLeafPassword(entry);
      dirty = true;
    }
    if (dirty) patch[LEAF_CONFIGS_KEY] = cleaned;
  }
  const legacy = await stGet('local', LEGACY_LEAF_CONFIG_KEY);
  if (hasPlaintextLeafPassword(legacy)) {
    patch[LEGACY_LEAF_CONFIG_KEY] = stripPlaintextLeafPassword(legacy);
  }
  return { patch, vaultDirty };
}

async function reconcileSessionSecrets(phrase, normalized, vaultIv = null) {
  if ((await sessionMnemonic()) !== phrase) return;
  try {
    await chrome.storage.session.set({
      [SESSION_SECRETS_KEY]: normalized,
      [SESSION_SECRETS_IV_KEY]: vaultIv || null,
    });
  } catch (e) {
    await chrome.storage.session.remove([SESSION_SECRETS_KEY, SESSION_SECRETS_IV_KEY]).catch(() => {});
    throw e;
  }
}

async function hasAnyPlaintextLeafPassword() {
  const all = await stGet('local', LEAF_CONFIGS_KEY);
  if (all && typeof all === 'object') {
    for (const entry of Object.values(all)) if (hasPlaintextLeafPassword(entry)) return true;
  }
  const legacy = await stGet('local', LEGACY_LEAF_CONFIG_KEY);
  return hasPlaintextLeafPassword(legacy);
}

async function updateVaultSecrets(mutator, { generation = null, allowSessionOnlyWithoutVault = false, cleanupTag = null } = {}) {
  const expectedGen = generation || walletGeneration();
  const guard = walletGuard(expectedGen);
  if (!guard()) throw walletStopped();
  return serializeVault(async () => {
    if (!guard()) throw walletStopped();
    const phrase = await sessionMnemonic();
    if (!phrase) throw new Error('the wallet is locked');
    const v = await stGet('local', VAULT_KEY);
    const keyB64 = await stGet('session', SESSION_VAULT_KEY);
    if (!v) {
      if (!allowSessionOnlyWithoutVault) throw new Error('no wallet exists yet');
      const cur = normalizeSecrets(await stGet('session', SESSION_SECRETS_KEY));
      const { patch } = await collectPlaintextCleanup(cur, { skipTag: cleanupTag });
      const changed = mutator(cur);
      if (!guard()) throw walletStopped();
      const normalized = normalizeSecrets(cur);
      if (Object.keys(patch).length) await chrome.storage.local.set(patch);
      if (changed !== false) await reconcileSessionSecrets(phrase, normalized, null);
      if (!guard()) throw walletStopped();
      return true;
    }
    if (!keyB64) throw new Error('lock and unlock the wallet to save the node password');
    const key = await importKeyB64(keyB64);
    const { mnemonic, secrets } = await decryptVaultWithKey(v, key);
    if (mnemonic !== phrase) throw walletStopped();
    const { patch, vaultDirty } = await collectPlaintextCleanup(secrets, { skipTag: cleanupTag });
    const changed = mutator(secrets);
    if (!guard()) throw walletStopped();
    const normalized = normalizeSecrets(secrets);
    let activeIv = v.iv || null;
    if (changed !== false || vaultDirty || Object.keys(patch).length) {
      const localPatch = { ...patch };
      if (changed !== false || vaultDirty) {
        const updated = await encryptVaultRecord(key, {
          salt: v.salt,
          iter: v.iter || PBKDF2_ITER,
          kdf: v.kdf || 'PBKDF2-SHA256',
        }, mnemonic, normalized);
        localPatch[VAULT_KEY] = updated;
        activeIv = updated.iv;
      }
      if (!guard()) throw walletStopped();
      await chrome.storage.local.set(localPatch);
    }
    await reconcileSessionSecrets(phrase, normalized, activeIv);
    if (!guard()) throw walletStopped();
    return true;
  });
}

// Store (or clear when empty) the leaf wallet's node password for `tag`,
// encrypted inside ext.vault and mirrored in chrome.storage.session.
export async function setLeafNodePassword(tag, password, opts = {}) {
  if (!tag || FORBIDDEN_KEYS.has(tag)) throw new Error('open the wallet first');
  const next = password == null ? '' : String(password);
  if (!next) return deleteLeafNodePassword(tag, opts);
  await updateVaultSecrets((secrets) => {
    if (!secrets.leafNodePasswords) secrets.leafNodePasswords = {};
    const hadSame = secrets.leafNodePasswords[tag] === next && !secrets.legacyLeafNodePassword;
    secrets.leafNodePasswords[tag] = next;
    delete secrets.legacyLeafNodePassword;
    return !hadSame;
  }, { ...opts, allowSessionOnlyWithoutVault: true, cleanupTag: tag });
}

// Remove any stored leaf node password for `tag` from ext.vault and session
// (atomically stripping any leftover legacy plaintext password for `tag`).
export async function deleteLeafNodePassword(tag, opts = {}) {
  if (!tag || FORBIDDEN_KEYS.has(tag)) return;
  if (!(await sessionMnemonic())) return;
  if (await vaultExists() && !(await stGet('session', SESSION_VAULT_KEY))) {
    if (!(await leafNodePassword(tag)) && !(await hasAnyPlaintextLeafPassword())) return;
  }
  await updateVaultSecrets((secrets) => {
    let changed = false;
    if (secrets.leafNodePasswords && Object.prototype.hasOwnProperty.call(secrets.leafNodePasswords, tag)) {
      delete secrets.leafNodePasswords[tag];
      changed = true;
    }
    if (secrets.legacyLeafNodePassword) {
      delete secrets.legacyLeafNodePassword;
      changed = true;
    }
    return changed;
  }, { ...opts, allowSessionOnlyWithoutVault: true, cleanupTag: tag });
}

export async function vaultLock() {
  beginWalletChange();
  try {
    await serializeVault(async () => {
      await clearSession();
    });
  } finally {
    await endWalletChange();
  }
}

// Atomically persist a wallet's sanitized leaf operator config alongside its
// encrypted leaf node password in ext.vault (and migrate any leftover legacy
// plaintext entries in ext.leaves.byWallet in the same commit).
export async function commitLeafJoin(tag, cfg, password, { generation = null } = {}) {
  if (!tag || FORBIDDEN_KEYS.has(tag)) throw new Error('open the wallet first');
  const expectedGen = generation || walletGeneration();
  const guard = walletGuard(expectedGen);
  if (!guard()) throw walletStopped();
  const nextPw = password == null ? '' : String(password);
  const cleanCfg = stripPlaintextLeafPassword(cfg);
  return serializeVault(async () => {
    if (!guard()) throw walletStopped();
    const phrase = await sessionMnemonic();
    if (!phrase) throw new Error('the wallet is locked');
    const v = await stGet('local', VAULT_KEY);
    const keyB64 = await stGet('session', SESSION_VAULT_KEY);
    const all = (await stGet('local', LEAF_CONFIGS_KEY)) || {};
    const nextAll = { ...all, [tag]: cleanCfg };

    if (!v) {
      const cur = normalizeSecrets(await stGet('session', SESSION_SECRETS_KEY));
      if (nextPw) {
        if (!cur.leafNodePasswords) cur.leafNodePasswords = {};
        cur.leafNodePasswords[tag] = nextPw;
      } else if (cur.leafNodePasswords) {
        delete cur.leafNodePasswords[tag];
      }
      delete cur.legacyLeafNodePassword;
      if (!guard()) throw walletStopped();
      await stSet('local', LEAF_CONFIGS_KEY, nextAll);
      await reconcileSessionSecrets(phrase, normalizeSecrets(cur), null);
      if (!guard()) throw walletStopped();
      return;
    }

    if (!keyB64) throw new Error('lock and unlock the wallet to save the node password');
    const key = await importKeyB64(keyB64);
    const { mnemonic, secrets } = await decryptVaultWithKey(v, key);
    if (mnemonic !== phrase) throw walletStopped();
    const nextSecrets = normalizeSecrets(secrets);

    // Migrate and strip any untouched legacy plaintext entries on other tags before rewriting the map.
    for (const [k, entry] of Object.entries(nextAll)) {
      if (k === tag || FORBIDDEN_KEYS.has(k) || !hasPlaintextLeafPassword(entry)) continue;
      const pw = readPlaintextLeafPassword(entry);
      if (pw) {
        if (!nextSecrets.leafNodePasswords) nextSecrets.leafNodePasswords = {};
        if (!nextSecrets.leafNodePasswords[k]) nextSecrets.leafNodePasswords[k] = pw;
      }
      nextAll[k] = stripPlaintextLeafPassword(entry);
    }

    if (nextPw) {
      if (!nextSecrets.leafNodePasswords) nextSecrets.leafNodePasswords = {};
      nextSecrets.leafNodePasswords[tag] = nextPw;
    } else if (nextSecrets.leafNodePasswords) {
      delete nextSecrets.leafNodePasswords[tag];
    }
    delete nextSecrets.legacyLeafNodePassword;

    const normalized = normalizeSecrets(nextSecrets);
    const updated = await encryptVaultRecord(key, {
      salt: v.salt,
      iter: v.iter || PBKDF2_ITER,
      kdf: v.kdf || 'PBKDF2-SHA256',
    }, mnemonic, normalized);
    const legacy = await stGet('local', LEGACY_LEAF_CONFIG_KEY);
    const localPatch = { [VAULT_KEY]: updated, [LEAF_CONFIGS_KEY]: nextAll };
    if (legacy) localPatch[LEGACY_LEAF_CONFIG_KEY] = null;
    if (!guard()) throw walletStopped();
    await chrome.storage.local.set(localPatch);
    if (legacy) await stDel('local', LEGACY_LEAF_CONFIG_KEY).catch(() => {});
    await reconcileSessionSecrets(phrase, normalized, updated.iv);
    if (!guard()) throw walletStopped();
  });
}

// Atomically remove a wallet's leaf operator config, any legacy ext.leaves
// entry that would otherwise re-promote, and its encrypted node password.
export async function commitLeafUnjoin(tag, { generation = null } = {}) {
  if (!tag || FORBIDDEN_KEYS.has(tag)) throw new Error('open the wallet first');
  const expectedGen = generation || walletGeneration();
  const guard = walletGuard(expectedGen);
  if (!guard()) throw walletStopped();
  return serializeVault(async () => {
    if (!guard()) throw walletStopped();
    const phrase = await sessionMnemonic();
    if (!phrase) throw new Error('the wallet is locked');
    const v = await stGet('local', VAULT_KEY);
    const keyB64 = await stGet('session', SESSION_VAULT_KEY);
    const all = (await stGet('local', LEAF_CONFIGS_KEY)) || {};
    const nextAll = { ...all };
    delete nextAll[tag];
    const legacy = await stGet('local', LEGACY_LEAF_CONFIG_KEY);

    if (!v) {
      const cur = normalizeSecrets(await stGet('session', SESSION_SECRETS_KEY));
      if (cur.leafNodePasswords) delete cur.leafNodePasswords[tag];
      delete cur.legacyLeafNodePassword;
      const localPatch = { [LEAF_CONFIGS_KEY]: nextAll };
      if (legacy) localPatch[LEGACY_LEAF_CONFIG_KEY] = null;
      if (!guard()) throw walletStopped();
      await chrome.storage.local.set(localPatch);
      if (legacy) await stDel('local', LEGACY_LEAF_CONFIG_KEY).catch(() => {});
      await reconcileSessionSecrets(phrase, normalizeSecrets(cur), null);
      if (!guard()) throw walletStopped();
      return;
    }

    if (!keyB64) throw new Error('lock and unlock the wallet to remove the node password');
    const key = await importKeyB64(keyB64);
    const { mnemonic, secrets } = await decryptVaultWithKey(v, key);
    if (mnemonic !== phrase) throw walletStopped();
    const nextSecrets = normalizeSecrets(secrets);

    for (const [k, entry] of Object.entries(nextAll)) {
      if (FORBIDDEN_KEYS.has(k) || !hasPlaintextLeafPassword(entry)) continue;
      const pw = readPlaintextLeafPassword(entry);
      if (pw) {
        if (!nextSecrets.leafNodePasswords) nextSecrets.leafNodePasswords = {};
        if (!nextSecrets.leafNodePasswords[k]) nextSecrets.leafNodePasswords[k] = pw;
      }
      nextAll[k] = stripPlaintextLeafPassword(entry);
    }

    if (nextSecrets.leafNodePasswords) delete nextSecrets.leafNodePasswords[tag];
    delete nextSecrets.legacyLeafNodePassword;

    const normalized = normalizeSecrets(nextSecrets);
    const updated = await encryptVaultRecord(key, {
      salt: v.salt,
      iter: v.iter || PBKDF2_ITER,
      kdf: v.kdf || 'PBKDF2-SHA256',
    }, mnemonic, normalized);
    const localPatch = { [VAULT_KEY]: updated, [LEAF_CONFIGS_KEY]: nextAll };
    if (legacy) localPatch[LEGACY_LEAF_CONFIG_KEY] = null;
    if (!guard()) throw walletStopped();
    await chrome.storage.local.set(localPatch);
    if (legacy) await stDel('local', LEGACY_LEAF_CONFIG_KEY).catch(() => {});
    await reconcileSessionSecrets(phrase, normalized, updated.iv);
    if (!guard()) throw walletStopped();
  });
}

// Serialized migration of a leftover legacy plaintext password on an existing
// `ext.leaves.byWallet[tag]` entry. Re-reads live storage inside the vault
// queue so a concurrent join or clear can never be overwritten by a stale read.
export async function migrateLegacyLeafEntry(tag, { guard = null } = {}) {
  if (!tag || FORBIDDEN_KEYS.has(tag)) return null;
  return serializeVault(async () => {
    if (guard && !guard()) throw walletStopped();
    const all = (await stGet('local', LEAF_CONFIGS_KEY)) || {};
    const entry = all[tag];
    if (!entry) return null;
    const clean = stripPlaintextLeafPassword(entry);
    if (!hasPlaintextLeafPassword(entry)) return clean;
    const phrase = await sessionMnemonic();
    if (!phrase) return clean;
    const v = await stGet('local', VAULT_KEY);
    const keyB64 = await stGet('session', SESSION_VAULT_KEY);
    if (v && !keyB64) return clean;

    const nextAll = { ...all, [tag]: clean };
    if (!v) {
      const cur = normalizeSecrets(await stGet('session', SESSION_SECRETS_KEY));
      const pw = readPlaintextLeafPassword(entry);
      if (pw) {
        if (!cur.leafNodePasswords) cur.leafNodePasswords = {};
        if (!cur.leafNodePasswords[tag]) cur.leafNodePasswords[tag] = pw;
      }
      if (guard && !guard()) throw walletStopped();
      await stSet('local', LEAF_CONFIGS_KEY, nextAll);
      await reconcileSessionSecrets(phrase, normalizeSecrets(cur), null);
      return clean;
    }

    const key = await importKeyB64(keyB64);
    const { mnemonic, secrets } = await decryptVaultWithKey(v, key);
    if (mnemonic !== phrase) throw walletStopped();
    const nextSecrets = normalizeSecrets(secrets);
    for (const [k, item] of Object.entries(nextAll)) {
      if (k === tag || FORBIDDEN_KEYS.has(k) || !hasPlaintextLeafPassword(item)) continue;
      const otherPw = readPlaintextLeafPassword(item);
      if (otherPw) {
        if (!nextSecrets.leafNodePasswords) nextSecrets.leafNodePasswords = {};
        if (!nextSecrets.leafNodePasswords[k]) nextSecrets.leafNodePasswords[k] = otherPw;
      }
      nextAll[k] = stripPlaintextLeafPassword(item);
    }
    const pw = readPlaintextLeafPassword(entry);
    if (pw) {
      if (!nextSecrets.leafNodePasswords) nextSecrets.leafNodePasswords = {};
      if (!nextSecrets.leafNodePasswords[tag]) nextSecrets.leafNodePasswords[tag] = pw;
    }
    const normalized = normalizeSecrets(nextSecrets);
    const updated = await encryptVaultRecord(key, {
      salt: v.salt,
      iter: v.iter || PBKDF2_ITER,
      kdf: v.kdf || 'PBKDF2-SHA256',
    }, mnemonic, normalized);
    if (guard && !guard()) throw walletStopped();
    await chrome.storage.local.set({ [VAULT_KEY]: updated, [LEAF_CONFIGS_KEY]: nextAll });
    await reconcileSessionSecrets(phrase, normalized, updated.iv);
    return clean;
  });
}

// Serialized, crash-idempotent promotion of legacy pre-byWallet `ext.leaves`
// into `ext.leaves.byWallet[tag]` (migrating/claiming any password in the same
// atomic commit when unlocked, never overwriting a concurrent join).
export async function promoteLegacyLeafConfig(tag, { guard = null } = {}) {
  if (!tag || FORBIDDEN_KEYS.has(tag)) return null;
  return serializeVault(async () => {
    if (guard && !guard()) throw walletStopped();
    const all = (await stGet('local', LEAF_CONFIGS_KEY)) || {};
    const legacy = await stGet('local', LEGACY_LEAF_CONFIG_KEY);
    if (all[tag]) {
      const clean = stripPlaintextLeafPassword(all[tag]);
      if (legacy && !hasPlaintextLeafPassword(legacy) && legacy.server === clean.server && legacy.node_url === clean.node_url) {
        await stDel('local', LEGACY_LEAF_CONFIG_KEY).catch(() => {});
      }
      return clean;
    }
    if (!legacy) return null;
    const clean = stripPlaintextLeafPassword(legacy);
    const phrase = await sessionMnemonic();
    const hasSecret = hasPlaintextLeafPassword(legacy);

    if (!phrase) {
      if (hasSecret) return clean;
      const anyOtherPlaintext = Object.values(all).some((e) => hasPlaintextLeafPassword(e));
      if (anyOtherPlaintext) return clean;
      const nextAll = { ...all, [tag]: clean };
      if (guard && !guard()) throw walletStopped();
      await chrome.storage.local.set({ [LEAF_CONFIGS_KEY]: nextAll, [LEGACY_LEAF_CONFIG_KEY]: null });
      await stDel('local', LEGACY_LEAF_CONFIG_KEY).catch(() => {});
      return clean;
    }

    const v = await stGet('local', VAULT_KEY);
    const keyB64 = await stGet('session', SESSION_VAULT_KEY);
    if (v && !keyB64) return clean;

    const nextAll = { ...all, [tag]: clean };
    if (!v) {
      const cur = normalizeSecrets(await stGet('session', SESSION_SECRETS_KEY));
      const pw = hasSecret ? readPlaintextLeafPassword(legacy) : (cur.legacyLeafNodePassword || '');
      if (pw) {
        if (!cur.leafNodePasswords) cur.leafNodePasswords = {};
        if (!cur.leafNodePasswords[tag]) cur.leafNodePasswords[tag] = pw;
      }
      delete cur.legacyLeafNodePassword;
      if (guard && !guard()) throw walletStopped();
      await chrome.storage.local.set({ [LEAF_CONFIGS_KEY]: nextAll, [LEGACY_LEAF_CONFIG_KEY]: null });
      await stDel('local', LEGACY_LEAF_CONFIG_KEY).catch(() => {});
      await reconcileSessionSecrets(phrase, normalizeSecrets(cur), null);
      return clean;
    }

    const key = await importKeyB64(keyB64);
    const { mnemonic, secrets } = await decryptVaultWithKey(v, key);
    if (mnemonic !== phrase) throw walletStopped();
    const nextSecrets = normalizeSecrets(secrets);
    for (const [k, entry] of Object.entries(nextAll)) {
      if (k === tag || FORBIDDEN_KEYS.has(k) || !hasPlaintextLeafPassword(entry)) continue;
      const otherPw = readPlaintextLeafPassword(entry);
      if (otherPw) {
        if (!nextSecrets.leafNodePasswords) nextSecrets.leafNodePasswords = {};
        if (!nextSecrets.leafNodePasswords[k]) nextSecrets.leafNodePasswords[k] = otherPw;
      }
      nextAll[k] = stripPlaintextLeafPassword(entry);
    }
    const pw = hasSecret ? readPlaintextLeafPassword(legacy) : (nextSecrets.legacyLeafNodePassword || '');
    if (pw) {
      if (!nextSecrets.leafNodePasswords) nextSecrets.leafNodePasswords = {};
      if (!nextSecrets.leafNodePasswords[tag]) nextSecrets.leafNodePasswords[tag] = pw;
    }
    delete nextSecrets.legacyLeafNodePassword;
    const normalized = normalizeSecrets(nextSecrets);
    const updated = await encryptVaultRecord(key, {
      salt: v.salt,
      iter: v.iter || PBKDF2_ITER,
      kdf: v.kdf || 'PBKDF2-SHA256',
    }, mnemonic, normalized);
    if (guard && !guard()) throw walletStopped();
    await chrome.storage.local.set({
      [VAULT_KEY]: updated,
      [LEAF_CONFIGS_KEY]: nextAll,
      [LEGACY_LEAF_CONFIG_KEY]: null,
    });
    await stDel('local', LEGACY_LEAF_CONFIG_KEY).catch(() => {});
    await reconcileSessionSecrets(phrase, normalized, updated.iv);
    return clean;
  });
}

// Destroy the vault entirely (requires the password as a deliberate barrier).
export async function vaultDestroy(password) {
  return serializeVault(async () => {
    const v = await stGet('local', VAULT_KEY);
    if (!v) throw new Error('no wallet exists yet');
    const key = await deriveKey(password, unb64(v.salt), v.iter || PBKDF2_ITER);
    await decryptVaultWithKey(v, key);   // throws on wrong password
    beginWalletChange();
    try {
      // Strip any legacy plaintext leaf passwords and clear session before deleting the
      // vault so a cleanup/session error propagates and can be retried cleanly.
      await stripPlaintextLeafPasswords();
      await clearSession();
      await stDel('local', VAULT_KEY);
    } finally {
      try { await clearSession().catch(() => {}); } finally { await endWalletChange(); }
    }
  });
}

// ---- auto-lock ----
export async function armAutoLock() {
  const settings = (await stGet('local', 'ext.settings')) || {};
  const mins = settings.autoLockMin || AUTOLOCK_MINUTES_DEFAULT;
  await chrome.alarms.create('autolock', { delayInMinutes: mins });
}

export async function touchAutoLock() {
  // Re-arm on activity so the timer is "minutes since last use".
  if (await sessionMnemonic()) await armAutoLock();
}
