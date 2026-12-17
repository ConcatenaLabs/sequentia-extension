// OpenAMP openampSignSpend confidential / unreadable output refusal (#249).
//
// Proves with real lwk_wasm decodeEnclaveSpend, src/openamp.js, src/openamp-spend.js,
// and src/provider-router.js that:
//   - Any confidential output (anyConfidential) or any output whose asset or amount
//     cannot be explicitly read is REFUSED before any approval modal is shown and
//     before any co-signature is produced (never mapped to -0 with a warning).
//   - Valid explicit restricted-asset spends where every output is readable
//     proceed normally to approval and produce the co-signature.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import './regtest/sw-stubs.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const wasmBytes = await readFile(ROOT + 'pkg/lwk_wasm_bg.wasm');
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const ASSET = 'c8eccacf0953e1931cd31e434d8319101cc36e6c38b0e2104d8687552fae3e40';
const revHex = (h) => h.match(/../g).reverse().join('');
const u64be = (n) => BigInt(n).toString(16).padStart(16, '0');

// Build a minimal Elements tx with explicit outputs.
function makeExplicitTxHex(prevTxid, prevVout, outputs) {
  const vBuf = Buffer.alloc(4);
  vBuf.writeUInt32LE(prevVout, 0);
  let h = '02000000' + '00' + '01' + revHex(prevTxid) + vBuf.toString('hex') + '00' + 'ffffffff';
  h += outputs.length.toString(16).padStart(2, '0');
  for (const o of outputs) {
    const spk = o.script || '';
    const spkLen = (spk.length / 2).toString(16).padStart(2, '0');
    h += '01' + revHex(o.asset) + '01' + u64be(o.value) + '00' + spkLen + spk;
  }
  return h + '00000000';
}

// Build a minimal Elements tx where output 0 has a confidential asset + value commitment.
function makeConfidentialTxHex(prevTxid, prevVout, recipientSpk, feeAsset) {
  const vBuf = Buffer.alloc(4);
  vBuf.writeUInt32LE(prevVout, 0);
  const spkLen = (recipientSpk.length / 2).toString(16).padStart(2, '0');
  return '02000000' + '00' + '01' +
    revHex(prevTxid) + vBuf.toString('hex') + '00' + 'ffffffff' +
    '02' +
    // Output 0: confidential asset prefix 0x0a + 32B, confidential value prefix 0x08 + 32B, nonce 0x00, script
    '0a' + '33'.repeat(32) + '08' + '44'.repeat(32) + '00' + spkLen + recipientSpk +
    // Output 1: explicit fee output
    '01' + revHex(feeAsset) + '01' + u64be(500) + '00' + '00' +
    '00000000';
}

const fakeAssetMeta = (k) => (k === 'oamp:' + ASSET || k === ASSET
  ? { ticker: 'RUSD', precision: 2 }
  : { ticker: '?', precision: 0 });

test('assertReadableSpendOutputs refuses confidential or unreadable outputs and allows explicit outputs', async () => {
  const { assertReadableSpendOutputs } = await import('../src/openamp-spend.js');
  const lwk = await import('../pkg/lwk_wasm.js');
  await lwk.default({ module_or_path: wasmBytes });
  const prevTxid = '11'.repeat(32);
  const recipientSpk = '5120' + '55'.repeat(32);

  // Real wasm decode on confidential tx -> any_confidential === true -> REFUSED.
  const confHex = makeConfidentialTxHex(prevTxid, 0, recipientSpk, ASSET);
  const confEffects = lwk.decodeEnclaveSpend(confHex, [], []);
  assert.equal(confEffects.any_confidential, true);
  assert.throws(() => assertReadableSpendOutputs(confEffects), /confidential.*refusing to sign/i);

  // Real wasm decode on explicit tx -> any_confidential === false -> ACCEPTED.
  const expHex = makeExplicitTxHex(prevTxid, 0, [
    { asset: ASSET, value: 2500n, script: recipientSpk },
    { asset: ASSET, value: 500n, script: '' },
  ]);
  const expEffects = lwk.decodeEnclaveSpend(expHex, [], []);
  assert.equal(expEffects.any_confidential, false);
  assert.doesNotThrow(() => assertReadableSpendOutputs(expEffects));

  // Unreadable asset or value even when any_confidential is false -> REFUSED.
  assert.throws(
    () => assertReadableSpendOutputs({ any_confidential: false, outputs: [{ asset: null, value: 100 }] }),
    /cannot be read.*refusing to sign/i,
  );
  assert.throws(
    () => assertReadableSpendOutputs({ any_confidential: false, outputs: [{ asset: ASSET, value: null }] }),
    /cannot be read.*refusing to sign/i,
  );
});

test('buildOpenampSpendDisplay refuses confidential/unreadable reviews instead of mapping to -0 or warning', async () => {
  const { buildOpenampSpendDisplay } = await import('../src/openamp-spend.js');
  const baseReview = {
    leaf: 'transfer',
    fromAid: 'a'.repeat(40),
    ticker: 'RUSD',
    precision: 2,
    inputs: 1,
    recipientAid: 'b'.repeat(40),
    paysRecipient: true,
    leaving: [{ asset: ASSET, value: '2500' }],
    change: 1,
    anyConfidential: false,
  };

  // Explicit review builds cleanly with exact negative delta and no warning.
  const ok = buildOpenampSpendDisplay('https://site.example', baseReview, fakeAssetMeta);
  assert.deepEqual(ok.deltas, [{ ticker: 'RUSD', atoms: '-2500', precision: 2 }]);
  assert.equal(ok.warning, undefined);

  // Confidential flag -> refused (never degraded to a warning).
  assert.throws(
    () => buildOpenampSpendDisplay('https://site.example', { ...baseReview, anyConfidential: true }, fakeAssetMeta),
    /confidential.*refusing to sign/i,
  );

  // Missing value -> refused (never mapped to '-0').
  assert.throws(
    () => buildOpenampSpendDisplay('https://site.example', { ...baseReview, leaving: [{ asset: ASSET, value: null }] }, fakeAssetMeta),
    /cannot be read.*refusing to sign/i,
  );

  // Missing asset -> refused.
  assert.throws(
    () => buildOpenampSpendDisplay('https://site.example', { ...baseReview, leaving: [{ asset: null, value: '100' }] }, fakeAssetMeta),
    /cannot be read.*refusing to sign/i,
  );
});

test('end-to-end provider-router openampSignSpend refuses confidential tx before approval and signs valid explicit tx', async () => {
  const prevTxid = '22'.repeat(32);
  const mySpk = '5120' + '66'.repeat(32);
  const recipientSpk = '5120' + '77'.repeat(32);
  const recipientAid = 'b'.repeat(40);
  // Minimal valid taproot leaf + control block (33 bytes: version 0xc0 + 32-byte internal key).
  const leafScript = '51'; // OP_1
  const controlBlock = 'c0' + '11'.repeat(32);

  let myAid = '';
  let forbidApproval = false;
  const openedTabs = [];
  chrome.tabs.create = async (opts) => {
    openedTabs.push(opts);
    if (forbidApproval) throw new Error('approval modal was unexpectedly opened');
    return { id: 900 + openedTabs.length };
  };

  globalThis.fetch = async (url, opts) => {
    const u = typeof url === 'string' ? url : (url && url.url) || String(url);
    if (u.endsWith('.wasm')) {
      return new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } });
    }
    const json = (v, status = 200) => {
      const r = new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
      Object.defineProperty(r, 'url', { value: u });
      return r;
    };
    if (u.includes('/openamp/v1/users') && opts && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      myAid = lwkMod.openampComputeAid(body.pubkeys);
      return json({ aid: myAid });
    }
    if (u.includes('/openamp/v1/assets')) return json({ assets: [{ id: ASSET, ticker: 'RUSD', precision: 2 }] });
    if (u.includes('/openamp/v1/users/' + myAid + '/address')) {
      return json({ script_pubkey: mySpk, transfer_leaf: leafScript, transfer_control: controlBlock });
    }
    if (u.includes('/openamp/v1/users/' + recipientAid + '/address')) {
      return json({ script_pubkey: recipientSpk });
    }
    if (u.includes('/openamp/v1/users/' + myAid)) return json({ categories: [], frozen: false });
    if (u.includes('/api/tx/' + prevTxid)) {
      return json({ vout: [{ asset: ASSET, value: 5000, scriptpubkey: mySpk }] });
    }
    return json({ error: 'not found' }, 404);
  };

  const lwkMod = await import('../pkg/lwk_wasm.js');
  const vault = await import('../src/vault.js');
  const engine = await import('../src/engine.js');
  const openamp = await import('../src/openamp.js');
  const permissions = await import('../src/permissions.js');
  const approvals = await import('../src/approvals.js');
  const { handleDappRequest } = await import('../src/provider-router.js');

  await vault.vaultCreate(MNEMONIC, 'test-password-123');
  await engine.openFromPhrase(MNEMONIC);
  assert.equal(await openamp.oampInit(), true);
  await permissions.grant('https://site.example');

  // 1) Confidential output spend -> rejected BEFORE any approval window opens and NO signature returned.
  const confHex = makeConfidentialTxHex(prevTxid, 0, recipientSpk, ASSET);
  const tabsBefore = openedTabs.length;
  forbidApproval = true;
  await assert.rejects(
    () => handleDappRequest('https://site.example', 'openampSignSpend', {
      asset: ASSET,
      tx: confHex,
      toSign: [{ input: 0, pubkey: openamp.xonly() }],
      recipientAid,
    }),
    /confidential.*refusing to sign/i,
  );
  forbidApproval = false;
  assert.equal(openedTabs.length, tabsBefore, 'no approval modal opened for confidential spend');

  // 2) Valid explicit spend -> opens approval with readable amounts and returns co-signature on approval.
  const expHex = makeExplicitTxHex(prevTxid, 0, [
    { asset: ASSET, value: 2500n, script: recipientSpk },
    { asset: ASSET, value: 2000n, script: mySpk },
    { asset: ASSET, value: 500n, script: '' },
  ]);
  const pendingPromise = handleDappRequest('https://site.example', 'openampSignSpend', {
    asset: ASSET,
    tx: expHex,
    toSign: [{ input: 0, pubkey: openamp.xonly() }],
    recipientAid,
  });

  // Wait for the approval tab to open and approve it.
  for (let i = 0; i < 40 && openedTabs.length === tabsBefore; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(openedTabs.length, tabsBefore + 1, 'approval modal opened for explicit spend');
  const approvalId = new URL(openedTabs[openedTabs.length - 1].url).searchParams.get('id');
  const shown = approvals.pendingApproval(approvalId);
  assert.deepEqual(shown.display.deltas, [{ ticker: 'RUSD', atoms: '-2500', precision: 2 }]);
  assert.equal(shown.display.warning, undefined);
  approvals.decideApproval(approvalId, true);

  const res = await pendingPromise;
  assert.ok(res && res.sigs && /^[0-9a-f]{128}$/i.test(res.sigs['0']), 'valid 64-byte BIP340 co-signature returned');
});

test('provider-router openampSignSpend has no confidential warning fallback or -0 mapping', () => {
  const routerSrc = readFileSync(new URL('../src/provider-router.js', import.meta.url), 'utf8');
  const start = routerSrc.indexOf("case 'openampSignSpend': {");
  const end = routerSrc.indexOf('\n    case ', start + 1);
  const block = routerSrc.slice(start, end);
  assert.ok(start > 0 && end > start);
  assert.doesNotMatch(block, /Part of this transaction is confidential/);
  assert.doesNotMatch(block, /\?\?\s*['"]0['"]/);
  assert.match(block, /buildOpenampSpendDisplay\(/);
});
