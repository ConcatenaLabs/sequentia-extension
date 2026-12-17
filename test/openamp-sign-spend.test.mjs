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

const FEE_ASSET = '11'.repeat(32);

// Build a minimal Elements tx with arbitrary inputs and explicit outputs.
function makeMultiInputExplicitTxHex(inputs, outputs) {
  let h = '02000000' + '00' + inputs.length.toString(16).padStart(2, '0');
  for (const inp of inputs) {
    const vBuf = Buffer.alloc(4);
    vBuf.writeUInt32LE(inp.vout, 0);
    h += revHex(inp.txid) + vBuf.toString('hex') + '00' + 'ffffffff';
  }
  h += outputs.length.toString(16).padStart(2, '0');
  for (const o of outputs) {
    const spk = o.script || '';
    const spkLen = (spk.length / 2).toString(16).padStart(2, '0');
    h += '01' + revHex(o.asset) + '01' + u64be(o.value) + '00' + spkLen + spk;
  }
  return h + '00000000';
}

// Build a minimal Elements tx with explicit outputs.
function makeExplicitTxHex(prevTxid, prevVout, outputs) {
  return makeMultiInputExplicitTxHex([{ txid: prevTxid, vout: prevVout }], outputs);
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

const fakeAssetMeta = (k) => {
  if (k === 'oamp:' + ASSET || k === ASSET) return { ticker: 'RUSD', precision: 2 };
  if (k === 'oamp:' + FEE_ASSET || k === FEE_ASSET) return { ticker: 'tSEQ', precision: 8 };
  return { ticker: '?', precision: 0 };
};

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

test('summarizeSpendEffects + buildOpenampSpendDisplay: explicit fee outflow, third-party inputs, and clawback amounts', async () => {
  const { summarizeSpendEffects, buildOpenampSpendDisplay } = await import('../src/openamp-spend.js');
  const lwk = await import('../pkg/lwk_wasm.js');
  await lwk.default({ module_or_path: wasmBytes });
  const mySpk = '5120' + '66'.repeat(32);
  const recipientSpk = '5120' + '77'.repeat(32);
  const thirdSpk = '5120' + '88'.repeat(32);
  const holderSpk = '5120' + '99'.repeat(32);

  // 1) Hostile explicit fee drain: user spends 5000 RUSD and ALL 5000 goes to explicit fee output.
  const feeDrainHex = makeExplicitTxHex('31'.repeat(32), 0, [
    { asset: ASSET, value: 5000n, script: '' },
  ]);
  const feeDrainPrevouts = [{ asset: ASSET, value: 5000n, script: mySpk }];
  const feeDrainEffects = lwk.decodeEnclaveSpend(feeDrainHex, feeDrainPrevouts, [mySpk]);
  const feeDrainSummary = summarizeSpendEffects(feeDrainEffects, { signedInputs: [0], prevouts: feeDrainPrevouts });
  const feeDrainDisp = buildOpenampSpendDisplay('https://evil.example', {
    leaf: 'transfer', fromAid: 'a'.repeat(40), ticker: 'RUSD', precision: 2, inputs: 1,
    recipientAid: null, paysRecipient: null, ...feeDrainSummary, anyConfidential: false,
  }, fakeAssetMeta);
  assert.deepEqual(feeDrainDisp.deltas, [{ ticker: 'RUSD', atoms: '-5000', precision: 2 }], 'hostile fee drain appears as full user outflow');
  assert.equal(feeDrainDisp.fee, '50 RUSD', 'explicit fee is displayed');

  // 2) Multi-party converted-fee transfer: third-party funds 1500 tSEQ (500 fee + 1000 change),
  //    user spends 5000 RUSD (2500 recipient + 2400 change + 100 convert fee).
  const multiHex = makeMultiInputExplicitTxHex(
    [{ txid: '32'.repeat(32), vout: 0 }, { txid: '33'.repeat(32), vout: 0 }],
    [
      { asset: ASSET, value: 2500n, script: recipientSpk },
      { asset: ASSET, value: 2400n, script: mySpk },
      { asset: ASSET, value: 100n, script: thirdSpk },
      { asset: FEE_ASSET, value: 500n, script: '' },
      { asset: FEE_ASSET, value: 1000n, script: thirdSpk },
    ],
  );
  const multiPrevouts = [
    { asset: ASSET, value: 5000n, script: mySpk },
    { asset: FEE_ASSET, value: 1500n, script: thirdSpk },
  ];
  const multiEffects = lwk.decodeEnclaveSpend(multiHex, multiPrevouts, [mySpk]);
  const multiSummary = summarizeSpendEffects(multiEffects, { signedInputs: [0], prevouts: multiPrevouts });
  const multiDisp = buildOpenampSpendDisplay('https://site.example', {
    leaf: 'transfer', fromAid: 'a'.repeat(40), ticker: 'RUSD', precision: 2, inputs: 1,
    recipientAid: 'b'.repeat(40), paysRecipient: true, ...multiSummary, anyConfidential: false,
  }, fakeAssetMeta);
  // True user net outflow is 5000 - 2400 = -2600 RUSD; third-party's 1000 tSEQ change is NOT attributed as user loss!
  assert.deepEqual(multiDisp.deltas, [{ ticker: 'RUSD', atoms: '-2600', precision: 2 }]);
  assert.equal(multiDisp.fee, '0.000005 tSEQ');

  // 3) Clawback seizing 5000 RUSD from holder to issuer (4500 to issuer, 500 explicit fee).
  const clawToIssuerHex = makeExplicitTxHex('34'.repeat(32), 0, [
    { asset: ASSET, value: 4500n, script: mySpk },
    { asset: ASSET, value: 500n, script: '' },
  ]);
  const clawPrevouts = [{ asset: ASSET, value: 5000n, script: holderSpk }];
  const clawEffects = lwk.decodeEnclaveSpend(clawToIssuerHex, clawPrevouts, [mySpk]);
  const clawSummary = summarizeSpendEffects(clawEffects, {
    leaf: 'claw', signedInputs: [0], fromScript: holderSpk, prevouts: clawPrevouts,
  });
  const clawDisp = buildOpenampSpendDisplay('https://issuer.example', {
    leaf: 'claw', fromAid: 'c'.repeat(40), ticker: 'RUSD', precision: 2, inputs: 1,
    recipientAid: null, paysRecipient: null, ...clawSummary, anyConfidential: false,
  }, fakeAssetMeta);
  assert.deepEqual(clawDisp.deltas, [{ ticker: 'RUSD', atoms: '4500', precision: 2 }], 'clawback displays seized receipt rather than deltas: []');
  assert.ok(clawDisp.rows.some(([k, v]) => k === 'Seized amount' && v === '50 RUSD'), 'clawback shows explicit seized amount row');
  assert.equal(clawDisp.fee, '5 RUSD');

  // 4) Clawback sweeping to a third-party address (0 to issuer, 4500 to recipient, 500 fee):
  //    third-party output is shown in its own row, NOT as '-4500' issuer loss in deltas.
  const clawOtherHex = makeExplicitTxHex('35'.repeat(32), 0, [
    { asset: ASSET, value: 4500n, script: recipientSpk },
    { asset: ASSET, value: 500n, script: '' },
  ]);
  const clawOtherEffects = lwk.decodeEnclaveSpend(clawOtherHex, clawPrevouts, [mySpk]);
  const clawOtherSummary = summarizeSpendEffects(clawOtherEffects, {
    leaf: 'claw', signedInputs: [0], fromScript: holderSpk, prevouts: clawPrevouts,
  });
  const clawOtherDisp = buildOpenampSpendDisplay('https://issuer.example', {
    leaf: 'claw', fromAid: 'c'.repeat(40), ticker: 'RUSD', precision: 2, inputs: 1,
    recipientAid: 'b'.repeat(40), paysRecipient: true, ...clawOtherSummary, anyConfidential: false,
  }, fakeAssetMeta);
  assert.deepEqual(clawOtherDisp.deltas, [], 'third-party output is NOT mislabeled as issuer loss in deltas');
  assert.ok(clawOtherDisp.rows.some(([k, v]) => k === 'Seized amount' && v === '50 RUSD'));
  assert.ok(clawOtherDisp.rows.some(([k, v]) => k === 'Recipient / Third-party outputs' && v === '45 RUSD'));
  assert.equal(clawOtherDisp.fee, '5 RUSD');

  // 5) Clawback where entire seized holder input goes to explicit fee (0 issuer inputs/outputs):
  //    seized amount and network fee are shown cleanly; issuer net delta is empty.
  const clawFeeOnlyHex = makeExplicitTxHex('36'.repeat(32), 0, [
    { asset: ASSET, value: 5000n, script: '' },
  ]);
  const clawFeeEffects = lwk.decodeEnclaveSpend(clawFeeOnlyHex, clawPrevouts, [mySpk]);
  const clawFeeSummary = summarizeSpendEffects(clawFeeEffects, {
    leaf: 'claw', signedInputs: [0], fromScript: holderSpk, prevouts: clawPrevouts,
  });
  const clawFeeDisp = buildOpenampSpendDisplay('https://issuer.example', {
    leaf: 'claw', fromAid: 'c'.repeat(40), ticker: 'RUSD', precision: 2, inputs: 1,
    recipientAid: null, paysRecipient: null, ...clawFeeSummary, anyConfidential: false,
  }, fakeAssetMeta);
  assert.deepEqual(clawFeeDisp.deltas, []);
  assert.ok(clawFeeDisp.rows.some(([k, v]) => k === 'Seized amount' && v === '50 RUSD'));
  assert.equal(clawFeeDisp.fee, '50 RUSD');

  // 6) Clawback with issuer-funded fee input AND third-party output:
  //    Input 0: holder 5000 RUSD; Input 1: issuer 1000 tSEQ (even if both are in signedInputs!).
  //    Outputs: 5000 RUSD to third-party recipient, 500 tSEQ explicit fee, 500 tSEQ change to issuer.
  const clawIssuerFeeHex = makeMultiInputExplicitTxHex(
    [{ txid: '37'.repeat(32), vout: 0 }, { txid: '38'.repeat(32), vout: 0 }],
    [
      { asset: ASSET, value: 5000n, script: recipientSpk },
      { asset: FEE_ASSET, value: 500n, script: '' },
      { asset: FEE_ASSET, value: 500n, script: mySpk },
    ],
  );
  const clawIssuerFeePrevouts = [
    { asset: ASSET, value: 5000n, script: holderSpk },
    { asset: FEE_ASSET, value: 1000n, script: mySpk },
  ];
  const clawIssuerFeeEffects = lwk.decodeEnclaveSpend(clawIssuerFeeHex, clawIssuerFeePrevouts, [mySpk]);
  const clawIssuerFeeSummary = summarizeSpendEffects(clawIssuerFeeEffects, {
    leaf: 'claw', signedInputs: [0, 1], fromScript: holderSpk, prevouts: clawIssuerFeePrevouts,
  });
  assert.deepEqual(clawIssuerFeeSummary.seized, [{ asset: ASSET, value: '5000' }],
    'issuer fee input is NOT mislabeled as seized');
  assert.deepEqual(clawIssuerFeeSummary.netDeltas, [{ asset: FEE_ASSET, delta: '-500' }],
    'issuer net delta is strictly mine outputs minus mine inputs (-500 tSEQ)');
  const clawIssuerFeeDisp = buildOpenampSpendDisplay('https://issuer.example', {
    leaf: 'claw', fromAid: 'c'.repeat(40), ticker: 'RUSD', precision: 2, inputs: 2,
    recipientAid: 'b'.repeat(40), paysRecipient: true, ...clawIssuerFeeSummary, anyConfidential: false,
  }, fakeAssetMeta);
  assert.deepEqual(clawIssuerFeeDisp.deltas, [{ ticker: 'tSEQ', atoms: '-500', precision: 8 }],
    'third-party 5000 RUSD output is NOT shown as issuer loss; only issuer -500 tSEQ fee delta appears');
  assert.ok(clawIssuerFeeDisp.rows.some(([k, v]) => k === 'Seized amount' && v === '50 RUSD'),
    'Seized amount contains ONLY holder RUSD, never issuer tSEQ');
  assert.ok(clawIssuerFeeDisp.rows.some(([k, v]) => k === 'Recipient / Third-party outputs' && v === '50 RUSD'),
    'Third-party output is shown separately');
  assert.equal(clawIssuerFeeDisp.fee, '0.000005 tSEQ');
});

test('end-to-end provider-router openampSignSpend and wallet prepareTransfer enforce readability, fee outflow, and clawback amounts', async () => {
  const prevTxid = '22'.repeat(32);
  const holderPrevTxid = '23'.repeat(32);
  const thirdPrevTxid = '24'.repeat(32);
  const issuerFeePrevTxid = '25'.repeat(32);
  const mySpk = '5120' + '66'.repeat(32);
  const recipientSpk = '5120' + '77'.repeat(32);
  const thirdSpk = '5120' + '88'.repeat(32);
  const holderSpk = '5120' + '99'.repeat(32);
  const recipientAid = 'b'.repeat(40);
  const holderAid = 'c'.repeat(40);
  // Minimal valid taproot leaf + control block (33 bytes: version 0xc0 + 32-byte internal key).
  const leafScript = '51'; // OP_1
  const controlBlock = 'c0' + '11'.repeat(32);

  let myAid = '';
  let forbidApproval = false;
  let nextTransferDraft = null;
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
    if (u.includes('/openamp/v1/transfers') && opts && opts.method === 'POST') {
      return json(nextTransferDraft);
    }
    if (u.includes('/openamp/v1/assets')) return json({ assets: [{ id: ASSET, ticker: 'RUSD', precision: 2 }] });
    if (u.includes('/openamp/v1/users/' + myAid + '/address')) {
      return json({ script_pubkey: mySpk, transfer_leaf: leafScript, transfer_control: controlBlock });
    }
    if (u.includes('/openamp/v1/users/' + recipientAid + '/address')) {
      return json({ script_pubkey: recipientSpk });
    }
    if (u.includes('/openamp/v1/users/' + holderAid + '/address')) {
      return json({ script_pubkey: holderSpk, claw_leaf: leafScript, claw_control: controlBlock });
    }
    if (u.includes('/openamp/v1/users/' + myAid)) return json({ categories: [], frozen: false });
    if (u.includes('/api/tx/' + prevTxid)) {
      return json({ vout: [{ asset: ASSET, value: 5000, scriptpubkey: mySpk }] });
    }
    if (u.includes('/api/tx/' + holderPrevTxid)) {
      return json({ vout: [{ asset: ASSET, value: 5000, scriptpubkey: holderSpk }] });
    }
    if (u.includes('/api/tx/' + thirdPrevTxid)) {
      return json({ vout: [{ asset: FEE_ASSET, value: 1500, scriptpubkey: thirdSpk }] });
    }
    if (u.includes('/api/tx/' + issuerFeePrevTxid)) {
      return json({ vout: [{ asset: FEE_ASSET, value: 1000, scriptpubkey: mySpk }] });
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

  async function runApproved(reqPromise, inspect) {
    const before = openedTabs.length;
    for (let i = 0; i < 40 && openedTabs.length === before; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(openedTabs.length, before + 1, 'approval modal opened');
    const approvalId = new URL(openedTabs[openedTabs.length - 1].url).searchParams.get('id');
    const shown = approvals.pendingApproval(approvalId);
    try {
      inspect(shown);
      approvals.decideApproval(approvalId, true);
    } catch (e) {
      approvals.decideApproval(approvalId, false);
      await reqPromise.catch(() => {});
      throw e;
    }
    return reqPromise;
  }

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

  // 2) Valid explicit spend (5000 in -> 2500 recipient + 2000 change + 500 explicit fee):
  //    net user outflow is -3000 RUSD (includes the 500 explicit fee) and explicit fee is shown.
  const expHex = makeExplicitTxHex(prevTxid, 0, [
    { asset: ASSET, value: 2500n, script: recipientSpk },
    { asset: ASSET, value: 2000n, script: mySpk },
    { asset: ASSET, value: 500n, script: '' },
  ]);
  const res = await runApproved(
    handleDappRequest('https://site.example', 'openampSignSpend', {
      asset: ASSET,
      tx: expHex,
      toSign: [{ input: 0, pubkey: openamp.xonly() }],
      recipientAid,
    }),
    (shown) => {
      assert.deepEqual(shown.display.deltas, [{ ticker: 'RUSD', atoms: '-3000', precision: 2 }]);
      assert.equal(shown.display.fee, '5 RUSD');
      assert.equal(shown.display.warning, undefined);
    },
  );
  assert.ok(res && res.sigs && /^[0-9a-f]{128}$/i.test(res.sigs['0']), 'valid 64-byte BIP340 co-signature returned');

  // 3) End-to-end clawback: shows seized amount row, non-empty deltas, and explicit fee.
  const clawHex = makeExplicitTxHex(holderPrevTxid, 0, [
    { asset: ASSET, value: 4500n, script: mySpk },
    { asset: ASSET, value: 500n, script: '' },
  ]);
  const clawRes = await runApproved(
    handleDappRequest('https://site.example', 'openampSignSpend', {
      asset: ASSET,
      tx: clawHex,
      toSign: [{ input: 0, pubkey: openamp.xonly() }],
      leaf: 'claw',
      fromAid: holderAid,
    }),
    (shown) => {
      assert.deepEqual(shown.display.deltas, [{ ticker: 'RUSD', atoms: '4500', precision: 2 }]);
      assert.ok(shown.display.rows.some(([k, v]) => k === 'Seized amount' && v === '50 RUSD'));
      assert.equal(shown.display.fee, '5 RUSD');
    },
  );
  assert.ok(clawRes && clawRes.sigs && /^[0-9a-f]{128}$/i.test(clawRes.sigs['0']));

  // 3b) End-to-end clawback with issuer-funded fee input + third-party output:
  //     issuer's fee input is NOT seized, third-party output is NOT shown as issuer loss in deltas.
  const clawIssuerFeeHex = makeMultiInputExplicitTxHex(
    [{ txid: holderPrevTxid, vout: 0 }, { txid: issuerFeePrevTxid, vout: 0 }],
    [
      { asset: ASSET, value: 5000n, script: recipientSpk },
      { asset: FEE_ASSET, value: 500n, script: '' },
      { asset: FEE_ASSET, value: 500n, script: mySpk },
    ],
  );
  const clawIssuerFeeRes = await runApproved(
    handleDappRequest('https://site.example', 'openampSignSpend', {
      asset: ASSET,
      tx: clawIssuerFeeHex,
      toSign: [{ input: 0, pubkey: openamp.xonly() }],
      recipientAid,
      leaf: 'claw',
      fromAid: holderAid,
    }),
    (shown) => {
      assert.ok(shown.display.rows.some(([k, v]) => k === 'Seized amount' && v === '50 RUSD'));
      assert.ok(shown.display.rows.some(([k, v]) => k === 'Recipient / Third-party outputs' && v === '50 RUSD'));
      assert.equal(shown.display.deltas.length, 1);
      assert.equal(shown.display.deltas[0].atoms, '-500');
      assert.ok(shown.display.fee && shown.display.fee.includes('500'));
    },
  );
  assert.ok(clawIssuerFeeRes && clawIssuerFeeRes.sigs && /^[0-9a-f]{128}$/i.test(clawIssuerFeeRes.sigs['0']));

  // 4) Wallet's own prepareTransfer refuses confidential outputs too!
  nextTransferDraft = {
    id: 'draft-conf',
    tx: confHex,
    to_sign: [{ input: 0, sighash: '00'.repeat(32) }],
  };
  await assert.rejects(
    () => openamp.prepareTransfer(ASSET, recipientAid, '2500'),
    /confidential.*refusing to sign/i,
  );

  // 5) Wallet's own prepareTransfer surfaces decoded explicit fee outflow even when server claims fee_sats: 0!
  const genesis = engine.getNetwork().genesisBlockHash();
  const expectedDigest = lwkMod.enclaveSighash(
    expHex,
    0,
    [{ asset: ASSET, value: 5000n, script: mySpk }],
    leafScript,
    controlBlock,
    genesis,
  );
  nextTransferDraft = {
    id: 'draft-ok-lied-fee',
    tx: expHex,
    to_sign: [{ input: 0, sighash: expectedDigest }],
    fee_sats: 0,
    convert_atoms: 0,
  };
  const prep = await openamp.prepareTransfer(ASSET, recipientAid, '2500');
  assert.equal(prep.review.anyConfidential, false);
  assert.equal(prep.review.networkFee, '500', 'decoded explicit fee overrides server fee_sats: 0');
  assert.deepEqual(prep.review.fees, [{ asset: ASSET, value: '500' }]);
  assert.deepEqual(prep.review.netDeltas, [{ asset: ASSET, delta: '-3000' }]);
  assert.equal(prep.review.convertFee, null);
  assert.ok(prep.review.outputs.some((o) => o.isFee && o.value === '500'), 'prepareTransfer keeps explicit fee output in review');
  openamp.dropTransfer(prep.id);

  // 6) Wallet's own prepareTransfer with converted fee: surfaces both decoded explicit fee and decoded convertFee
  //    even when server claims fee_sats: 0 and convert_atoms: 0.
  const convHex = makeMultiInputExplicitTxHex(
    [{ txid: prevTxid, vout: 0 }, { txid: thirdPrevTxid, vout: 0 }],
    [
      { asset: ASSET, value: 2500n, script: recipientSpk },
      { asset: ASSET, value: 2400n, script: mySpk },
      { asset: ASSET, value: 100n, script: thirdSpk },
      { asset: FEE_ASSET, value: 500n, script: '' },
      { asset: FEE_ASSET, value: 1000n, script: thirdSpk },
    ],
  );
  const convDigest = lwkMod.enclaveSighash(
    convHex,
    0,
    [
      { asset: ASSET, value: 5000n, script: mySpk },
      { asset: FEE_ASSET, value: 1500n, script: thirdSpk },
    ],
    leafScript,
    controlBlock,
    genesis,
  );
  nextTransferDraft = {
    id: 'draft-conv-lied',
    tx: convHex,
    to_sign: [{ input: 0, sighash: convDigest }],
    fee_sats: 0,
    convert_atoms: 0,
  };
  const convPrep = await openamp.prepareTransfer(ASSET, recipientAid, '2500');
  assert.equal(convPrep.review.networkFee, '500', 'decoded explicit network fee surfaced despite fee_sats: 0');
  assert.deepEqual(convPrep.review.fees, [{ asset: FEE_ASSET, value: '500' }]);
  assert.deepEqual(convPrep.review.netDeltas, [{ asset: ASSET, delta: '-2600' }]);
  assert.equal(convPrep.review.convertFee, '100', 'decoded in-asset convert fee surfaced despite convert_atoms: 0');
  openamp.dropTransfer(convPrep.id);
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
