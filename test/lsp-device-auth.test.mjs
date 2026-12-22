// Hosted-node requests are signed with the wallet's device transport key, the
// keys are dropped when the wallet locks or changes, and the signer's default
// daily payment limit stays in force.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import './regtest/sw-stubs.mjs';
import { secp256k1, sha256 } from '../vendor/btc.js';
import { authPayload, bodyHash, devicePubkeyOf } from '../vendor/lsp-auth.js';
import { lnDeriveNode, lnDeriveAsset } from '../vendor/seqln-keys.js';
import { seqlnPaymentLimits, DEFAULT_PAYMENT_LIMIT } from '../vendor/seqln.js';
import { lnLimitRefusal } from '../vendor/ln-limit.js';
import { prettyErr } from '../src/util.js';
import { LSP } from '../src/config.js';
import * as engine from '../src/engine.js';
import * as A from '../src/assets.js';
import { nodePayStatus, lnInit, paymentRatesNow } from '../src/ln.js';

const ROOT = new URL('..', import.meta.url).pathname;
const WALLET = process.env.WEB_WALLET_DIR || '/home/aejkohl/sequentia-web-wallet';
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const OTHER = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong';
const ASSET = '11'.repeat(32);
const HASH = 'ab'.repeat(32);

function read(rel) { return readFileSync(ROOT + rel, 'utf8'); }

function walkJs(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === 'pkg' || name === 'test') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkJs(p, out);
    else if (/\.(js|mjs|html)$/.test(name)) out.push(p);
  }
  return out;
}

const unhex = (h) => Uint8Array.from(String(h).match(/../g).map((x) => parseInt(x, 16)));

function targetOf(url) {
  const base = new URL(LSP.url);
  const full = new URL(url);
  const prefix = base.pathname.replace(/\/+$/, '');
  return (full.pathname.startsWith(prefix) ? full.pathname.slice(prefix.length) : full.pathname) + full.search;
}

function assertSigned(call, pub) {
  const h = call.headers;
  assert.equal(h['x-seqln-device-key'], pub);
  assert.match(h['x-seqln-signature'], /^[0-9a-f]{128}$/);
  const payload = authPayload({
    method: 'GET',
    target: targetOf(call.url),
    bodySha256: bodyHash(undefined),
    timestamp: h['x-seqln-timestamp'],
    nonce: h['x-seqln-nonce'],
    key: pub,
  });
  const digest = sha256(new TextEncoder().encode(payload));
  assert.equal(secp256k1.verify(unhex(h['x-seqln-signature']), digest, unhex(pub), { prehash: false }), true);
  assert.equal(call.url.includes('/node/provision'), false);
  assert.match(call.url, /\/node\/pay-status\?/);
}

test('vendored seqln.js, lsp-auth.js and ln-limit.js match the web wallet', (t) => {
  if (!existsSync(join(WALLET, '.git'))) {
    t.skip('web-wallet checkout not present');
    return;
  }
  for (const name of ['seqln.js', 'lsp-auth.js', 'ln-limit.js']) {
    const up = execFileSync('git', ['-C', WALLET, 'show', 'origin/main:' + name], { maxBuffer: 20 * 1024 * 1024 });
    const local = readFileSync(ROOT + 'vendor/' + name);
    assert.ok(Buffer.isBuffer(up) && local.equals(up), name + ' is not the web wallet\'s origin/main copy');
  }
});

test('the extension wires the device key, drops it on lock, and keeps the default payment limit', () => {
  const ln = read('src/ln.js');
  const off = read('offscreen.js');
  const bg = read('background.js');
  const engineSrc = read('src/engine.js');
  const ark = read('src/ln-to-ark.js');
  const assets = read('src/assets.js');
  assert.match(ln, /setDeviceKeyResolver\(deviceKeyForNode\)/);
  assert.match(ln, /engine\.addWalletChangeHook\(\(\) => \{\n  forgetDeviceKeys\(\);/);
  assert.match(ln, /setPaymentRates\(paymentRatesNow\(\)\)/);
  assert.match(ln, /A\.setRatesListener\(pushPaymentRates\)/);
  assert.match(ln, /return seqlnNodePayStatus\(\{ node_key, payment_hash \}\)/);
  assert.doesNotMatch(ln, /paymentLimits\s*:/);
  assert.match(off, /setDeviceKeyResolver\(/);
  assert.match(off, /forgetDeviceKeys\(\)/);
  assert.match(off, /op === 'forget-device-keys'/);
  assert.match(off, /walletGen\+\+/);
  assert.match(off, /assertActiveGen\(/);
  assert.match(off, /disconnectProvisioned\(\)/);
  assert.match(off, /setPaymentRates\(r\.result\)/);
  assert.doesNotMatch(off, /paymentLimits\s*:/);
  assert.match(bg, /'lnPaymentRates': async \(\) => \{ ln\.pushPaymentRates\(\); return ln\.paymentRatesNow\(\); \}/);
  assert.match(bg, /'lnPaymentRates'/);
  assert.match(engineSrc, /export function closeWallet\(\) \{[\s\S]*walletChanged\(\)/);
  assert.match(engineSrc, /export async function openFromPhrase\(phrase, guard = null\) \{[\s\S]*walletChanged\(\)/);
  assert.match(bg, /async function doLock\(\) \{[\s\S]*?engine\.closeWallet\(\)/);
  assert.match(bg, /'create': async \(\{ mnemonic, password \}\) => \{[\s\S]*?engine\.closeWallet\(\)/);
  assert.match(bg, /'removeWallet': async \(\{ password \}\) => \{[\s\S]*?engine\.closeWallet\(\)/);
  assert.match(ark, /allowanceAtoms\(seqlnPaymentLimits\(\), kind, signerRate\(kind\)\)/);
  assert.doesNotMatch(ark, /SIGNER_DEFAULT_ATOMS|paymentLimits\s*:/);
  assert.match(assets, /function tellRates\(\)/);
  assert.match(assets, /export async function fetchFeeRates\(\) \{[\s\S]*tellRates\(\);\n    return true;/);
  for (const p of walkJs(ROOT)) {
    const text = readFileSync(p, 'utf8');
    assert.equal(/\bseqlnNodes\b/.test(text), false, p);
    assert.equal(/\bNO_PAYMENT_LIMIT\b/.test(text), false, p);
  }
  const said = prettyErr(new Error('Your device declined the payment: over its limit'));
  assert.match(said, /daily limit/);
  assert.match(said, /1,000 USD/);
  assert.equal(lnLimitRefusal('route not found'), null);
  assert.equal(prettyErr(new Error('route not found')), 'route not found');
});

test('a /node request is signed with the open wallet\'s device key, and not after lock or a switch', async () => {
  const wasmBytes = await readFile(ROOT + 'pkg/lwk_wasm_bg.wasm');
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('lwk_wasm') || u.endsWith('.wasm')) return new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } });
    if (u.includes('/feerates')) return json({ bitcoin: 50_000_000 });
    if (u.includes('/prices')) return json({ BTC: 2 });
    return json({});
  };
  await engine.openFromPhrase(PHRASE);
  assert.equal(engine.getMnemonic(), PHRASE);
  await A.fetchFeeRates();
  await A.loadPrices();
  const rates = paymentRatesNow();
  assert.equal(rates[engine.getPolicyHex()], 50_000_000);
  assert.equal(rates.btc, 200_000_000);

  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), headers: { ...(opts && opts.headers) } });
    return { ok: true, status: 200, text: async () => '{"state":"none"}' };
  };
  lnInit();
  const limits = seqlnPaymentLimits();
  assert.equal(limits.reference, 100_000_000_000);
  assert.notEqual(limits.reference, null);
  assert.equal(limits.period, DEFAULT_PAYMENT_LIMIT.period);
  assert.equal(limits.default, undefined);

  const btcPub = devicePubkeyOf(lnDeriveNode(PHRASE, 'btc').transportPrivkey);
  const seqPub = devicePubkeyOf(lnDeriveAsset(PHRASE, ASSET).transportPrivkey);
  const btcKey = 'btc:' + btcPub;
  const seqKey = 'seq:' + ASSET + ':' + seqPub;
  await nodePayStatus({ node_key: btcKey, payment_hash: HASH });
  await nodePayStatus({ node_key: seqKey, payment_hash: HASH });
  assert.equal(calls.length, 2);
  assertSigned(calls[0], btcPub);
  assertSigned(calls[1], seqPub);

  // Malformed node identifiers never resolve to a cached transport key or signature.
  calls.length = 0;
  await nodePayStatus({ node_key: 'btc:not-a-pubkey', payment_hash: HASH });
  await nodePayStatus({ node_key: 'seq:' + ASSET + ':', payment_hash: HASH });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers['x-seqln-signature'], undefined);
  assert.equal(calls[1].headers['x-seqln-signature'], undefined);

  const sent = [];
  chrome.runtime.sendMessage = async (msg) => { sent.push(msg); return undefined; };
  engine.closeWallet();
  assert.equal(engine.getMnemonic(), null);
  assert.ok(sent.some((m) => m && m.scope === 'oln' && m.op === 'forget-device-keys'));
  calls.length = 0;
  await nodePayStatus({ node_key: btcKey, payment_hash: HASH });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers['x-seqln-signature'], undefined);
  assert.equal(calls[0].headers['x-seqln-device-key'], undefined);

  await engine.openFromPhrase(OTHER);
  const otherPub = devicePubkeyOf(lnDeriveNode(OTHER, 'btc').transportPrivkey);
  assert.notEqual(otherPub, btcPub);
  calls.length = 0;
  await nodePayStatus({ node_key: btcKey, payment_hash: HASH });
  assert.equal(calls[0].headers['x-seqln-signature'], undefined, 'another wallet does not sign for the first');
  calls.length = 0;
  await nodePayStatus({ node_key: 'btc:' + otherPub, payment_hash: HASH });
  assertSigned(calls[0], otherPub);
  engine.closeWallet();
});
