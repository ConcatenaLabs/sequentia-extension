// OpenAMP enclave cryptographic verification and wallet-switch identity cleanup.
//
// The policy server is never trusted for the keys an enclave is built on. What it says of an asset's
// policy key, issuer key and clawback, of an enclave script, and of an address is checked here
// against the asset's issuance as the explorer serves it, and anything that does not match is refused
// (fail closed). These tests run src/openamp.js, the real wasm and the vendored verifier against a
// mocked policy server and explorer, including a server that lies consistently in every answer.
//
// The second half proves a lock, another wallet and a removal each drop the cached identity, deposit
// reads, balances and verified contracts of the wallet before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { schnorr, sha256 } from '../vendor/btc.js';
import './regtest/sw-stubs.mjs';
import { makeIssuance, clawSiblingOf, tagged, bech32mAddress, blech32mAddress } from './helpers/oamp-issuance.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const wasmBytes = await readFile(ROOT + 'pkg/lwk_wasm_bg.wasm');
const MNEMONIC_A = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const MNEMONIC_B = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const NUMS = '50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0';
const POLICY_X = '4d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766';
const ATTACKER_X = 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const RECIPIENT_X = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const HOLDER_X = 'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9';
const BLIND_KEY = '02' + RECIPIENT_X;
const FEE_ASSET = '11'.repeat(32);
const revHex = (h) => h.match(/../g).reverse().join('');
const u64be = (n) => BigInt(n).toString(16).padStart(16, '0');
const hex = (b) => Buffer.from(b).toString('hex');

// An Elements tx of explicit outputs spending the given outpoints.
function explicitTx(inputs, outputs) {
  let h = '02000000' + '00' + inputs.length.toString(16).padStart(2, '0');
  for (const inp of inputs) {
    const v = Buffer.alloc(4); v.writeUInt32LE(inp.vout, 0);
    h += revHex(inp.txid) + v.toString('hex') + '00' + 'ffffffff';
  }
  h += outputs.length.toString(16).padStart(2, '0');
  for (const o of outputs) {
    const spk = o.script || '';
    h += '01' + revHex(o.asset) + '01' + u64be(o.value) + '00' + (spk.length / 2).toString(16).padStart(2, '0') + spk;
  }
  return h + '00000000';
}

// The enclave of `userX` under `policyX` (and a clawback sibling when given): script, transfer leaf and
// control block, derived independently of the code under test.
function enclave(userX, policyX = POLICY_X, sibling = '') {
  const leaf = '20' + userX + 'ad20' + policyX + 'ac';
  const leafBytes = Buffer.from(leaf, 'hex');
  let root = tagged('TapLeaf/elements', Buffer.from([0xc4, leafBytes.length]), leafBytes);
  if (sibling) {
    const sib = Buffer.from(sibling, 'hex');
    root = Buffer.compare(root, sib) <= 0 ? tagged('TapBranch/elements', root, sib) : tagged('TapBranch/elements', sib, root);
  }
  const internal = Buffer.from(NUMS, 'hex');
  const tw = BigInt('0x' + hex(tagged('TapTweak/elements', internal, root)));
  const { x, y } = schnorr.utils.lift_x(BigInt('0x' + NUMS)).add(schnorr.Point.BASE.multiply(tw)).toAffine();
  const program = x.toString(16).padStart(64, '0');
  return { script: '5120' + program, program, leaf, control: (0xc4 | Number(y & 1n)).toString(16).padStart(2, '0') + NUMS + sibling };
}

// ── the mocked policy server and explorer ───────────────────────────────────────────────────────────
const srv = {
  aidOf: new Map(),             // aid -> user x-only
  assets: new Map(),            // asset id -> the record /v1/assets/<id> serves
  list: [],                     // /v1/assets
  address: null,                // (aid, assetId) -> the /address body
  balance: () => '5000',
  txs: new Map(),               // explorer txid -> tx
  hits: { asset: 0 },
  initFails: false,
  holdBalance: null,            // a promise a balance read waits on
  nextDraft: null,
  holdUsers: null,              // one-shot: a promise (true = fail) the next register call waits on
  holdComplete: null,           // one-shot: a promise the next /complete call waits on
};
let lwk;
globalThis.fetch = async (url, opts) => {
  const u = typeof url === 'string' ? url : (url && url.url) || String(url);
  if (u.endsWith('.wasm')) return new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } });
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
  const post = opts && opts.method === 'POST';
  let m;
  if (u.includes('/openamp/v1/users') && post && !u.includes('/complete')) {
    if (srv.holdUsers) { const g = srv.holdUsers; srv.holdUsers = null; if (await g) return json({ error: 'policy server down' }, 503); }
    if (srv.initFails) return json({ error: 'policy server down' }, 503);
    const pubkeys = JSON.parse(opts.body).pubkeys;
    const aid = lwk.openampComputeAid(pubkeys);
    srv.aidOf.set(aid, pubkeys[0]);
    return json({ aid });
  }
  if (u.includes('/openamp/v1/transfers') && u.endsWith('/complete') && post) {
    if (srv.holdComplete) { const g = srv.holdComplete; srv.holdComplete = null; await g; }
    return json({ txid: 'ab'.repeat(32) });
  }
  if (u.includes('/openamp/v1/transfers') && post) return json(srv.nextDraft);
  if ((m = /\/openamp\/v1\/assets\/([0-9a-f]{64})$/.exec(u))) {
    srv.hits.asset++;
    const a = srv.assets.get(m[1]);
    return a ? json(a) : json({ error: 'unknown asset' }, 404);
  }
  if (u.endsWith('/openamp/v1/assets')) return json({ assets: srv.list });
  if ((m = /\/openamp\/v1\/users\/([0-9a-f]{40})\/address\?asset=([0-9a-f]{64})/.exec(u))) return json(srv.address(m[1], m[2]));
  if ((m = /\/openamp\/v1\/users\/([0-9a-f]{40})\/balance/.exec(u))) {
    if (srv.holdBalance) await srv.holdBalance;
    return json({ atoms: srv.balance(m[1]) });
  }
  if ((m = /\/openamp\/v1\/users\/([0-9a-f]{40})$/.exec(u))) return json({ aid: m[1], pubkeys: [srv.aidOf.get(m[1])], categories: [], frozen: false });
  if ((m = /\/api\/tx\/([0-9a-f]{64})$/.exec(u))) {
    const t = srv.txs.get(m[1]);
    return t ? json(t) : json({ error: 'not found' }, 404);
  }
  return json({ error: 'not found' }, 404);
};

lwk = await import('../pkg/lwk_wasm.js');
const vault = await import('../src/vault.js');
const engine = await import('../src/engine.js');
const openamp = await import('../src/openamp.js');
const { stGet, stSet } = await import('../src/util.js');

let issuerX;      // wallet A's enclave key: the issuer of the clawback asset
let CLAW;         // the asset with a clawback, issued by wallet A
let PLAIN;        // an asset without one
let myAid;

async function openWallet(mnemonic) {
  openamp.resetOpenamp();
  engine.closeWallet();
  await engine.openFromPhrase(mnemonic);
}

// The honest answers for `assetId`'s record and the explorer, and an honest /address for any holder.
function serveHonest(issuances) {
  srv.assets.clear(); srv.txs.clear(); srv.list = [];
  for (const i of issuances) {
    srv.assets.set(i.assetId, i.asset);
    srv.txs.set(i.issueTxid, i.tx);
    srv.list.push({ id: i.assetId, ticker: 'RUSD', precision: 2, rules: { fee_convert_atoms: 100 } });
  }
  srv.address = (aid, assetId) => honestAddress(srv.aidOf.get(aid), assetId);
}
function siblingFor(assetId) {
  const i = [CLAW, PLAIN].find((x) => x.assetId === assetId);
  return i.contract.openamp.clawback ? clawSiblingOf(i.contract.issuer_pubkey, POLICY_X) : '';
}
function honestAddress(userX, assetId, { policyX = POLICY_X, sibling = siblingFor(assetId), address = 'unblinded' } = {}) {
  const e = enclave(userX, policyX, sibling);
  const out = { user_pubkey: userX, script_pubkey: e.script, transfer_leaf: e.leaf, transfer_control: e.control };
  out.address = address === 'confidential' ? blech32mAddress('tlq', BLIND_KEY, e.program) : bech32mAddress('tex', e.program);
  if (sibling) {
    const tl = Buffer.from(e.leaf, 'hex');
    out.claw_leaf = '20' + issuerX + 'ad20' + policyX + 'ac';
    out.claw_control = e.control.slice(0, 2) + NUMS + hex(tagged('TapLeaf/elements', Buffer.from([0xc4, tl.length]), tl));
  }
  return out;
}
// A wallet's enclave identity registered and its assets read, from nothing.
// The server starts honest; `tamper` changes what it serves before the wallet reads anything, so the
// verified-contract cache cannot already hold the honest record.
async function boot(mnemonic = MNEMONIC_A, tamper = null) {
  serveHonest([CLAW, PLAIN]);
  if (tamper) tamper();
  await openWallet(mnemonic);
  assert.equal(await openamp.oampInit(), true);
  return openamp.aid();
}

test('setup: wallet A, a clawback asset it issued, and one without a clawback', async () => {
  await vault.vaultCreate(MNEMONIC_A, 'test-password-123');
  await engine.openFromPhrase(MNEMONIC_A);
  issuerX = engine.getSigner().openampXonlyPubkey();
  CLAW = makeIssuance({ policyX: POLICY_X, issuerX, clawback: true, name: 'Bond <A> & co' });
  PLAIN = makeIssuance({ policyX: POLICY_X, issuerX: RECIPIENT_X, clawback: false, name: 'Plain', spendTxid: '12'.repeat(32), vout: 1 });
  assert.notEqual(CLAW.assetId, PLAIN.assetId);
  serveHonest([CLAW, PLAIN]);
  myAid = await boot();
  assert.equal(openamp.xonly(), issuerX);
});

// ── receive / deposit address ───────────────────────────────────────────────────────────────────────

test('receive: an unblinded deposit address backed by the issuance is shown', async () => {
  await boot();
  for (const i of [CLAW, PLAIN]) {
    const addr = honestAddress(openamp.xonly(), i.assetId);
    srv.address = () => addr;
    assert.equal(await openamp.depositAddress(i.assetId), addr.address, i.contract.openamp.clawback ? 'with clawback leaf' : 'without');
  }
  serveHonest([CLAW, PLAIN]);
});

test('receive: a confidential (blech32m) deposit address backed by the issuance is shown', async () => {
  await boot();
  const addr = honestAddress(openamp.xonly(), CLAW.assetId, { address: 'confidential' });
  assert.match(addr.address, /^tlq1/);
  srv.address = () => addr;
  assert.equal(await openamp.depositAddress(CLAW.assetId), addr.address);
  serveHonest([CLAW, PLAIN]);
});

test('receive: an address that decodes to some other script is refused, unblinded and confidential', async () => {
  await boot();
  const other = enclave(ATTACKER_X, POLICY_X, siblingFor(CLAW.assetId));
  for (const address of [bech32mAddress('tex', other.program), blech32mAddress('tlq', BLIND_KEY, other.program)]) {
    const addr = { ...honestAddress(openamp.xonly(), CLAW.assetId), address };
    srv.address = () => addr;
    await assert.rejects(() => openamp.depositAddress(CLAW.assetId), /address does not match locally derived script/);
  }
  // A string that is not an address at all.
  srv.address = () => ({ ...honestAddress(openamp.xonly(), CLAW.assetId), address: 'tex1notanaddress' });
  await assert.rejects(() => openamp.depositAddress(CLAW.assetId));
  srv.address = () => ({ ...honestAddress(openamp.xonly(), CLAW.assetId), address: '' });
  await assert.rejects(() => openamp.depositAddress(CLAW.assetId), /missing enclave address/);
  serveHonest([CLAW, PLAIN]);
});

test('receive: a script_pubkey that is not the one derived from the leaf is refused', async () => {
  await boot();
  const forged = enclave(ATTACKER_X, POLICY_X, siblingFor(CLAW.assetId));
  srv.address = () => ({ ...honestAddress(openamp.xonly(), CLAW.assetId), script_pubkey: forged.script, address: bech32mAddress('tex', forged.program) });
  await assert.rejects(() => openamp.depositAddress(CLAW.assetId), /script_pubkey does not match/);
  serveHonest([CLAW, PLAIN]);
});

test('receive: an enclave of another holder (a forged leaf for another key) is refused', async () => {
  await boot();
  const e = enclave(ATTACKER_X, POLICY_X, siblingFor(CLAW.assetId));
  srv.address = () => ({ user_pubkey: ATTACKER_X, script_pubkey: e.script, transfer_leaf: e.leaf, transfer_control: e.control, address: bech32mAddress('tex', e.program) });
  await assert.rejects(() => openamp.depositAddress(CLAW.assetId), /does not commit to your enclave pubkey/);
  serveHonest([CLAW, PLAIN]);
});

test('receive: a wrong policy pubkey in the enclave is refused even when script and address agree with it', async () => {
  await boot();
  srv.address = () => honestAddress(openamp.xonly(), CLAW.assetId, { policyX: ATTACKER_X });
  await assert.rejects(() => openamp.depositAddress(CLAW.assetId), /policy key does not match asset/);
  serveHonest([CLAW, PLAIN]);
});

test('receive: a wrong issuer pubkey in the clawback leaf is refused', async () => {
  await boot();
  srv.address = () => honestAddress(openamp.xonly(), CLAW.assetId, { sibling: clawSiblingOf(ATTACKER_X, POLICY_X) });
  await assert.rejects(() => openamp.depositAddress(CLAW.assetId), /clawback leaf does not match asset/);
  serveHonest([CLAW, PLAIN]);
});

test('receive: an omitted clawback leaf on a clawback asset is refused', async () => {
  await boot();
  srv.address = () => honestAddress(openamp.xonly(), CLAW.assetId, { sibling: '' });
  await assert.rejects(() => openamp.depositAddress(CLAW.assetId), /clawback leaf does not match asset/);
  serveHonest([CLAW, PLAIN]);
});

test('receive: a clawback leaf added to an asset that commits to none is refused', async () => {
  await boot();
  srv.address = () => honestAddress(openamp.xonly(), PLAIN.assetId, { sibling: clawSiblingOf(ATTACKER_X, POLICY_X) });
  await assert.rejects(() => openamp.depositAddress(PLAIN.assetId), /clawback leaf does not match asset/);
  serveHonest([CLAW, PLAIN]);
});

test('receive: /v1/assets and /address colluding on a forged policy key are refused against the issuance', async () => {
  // The server invents a contract with its own policy key and serves an enclave consistent with it.
  const forged = makeIssuance({ policyX: ATTACKER_X, issuerX, clawback: true, name: 'Bond <A> & co' });
  const variants = {
    'forged contract with its own hash and the real issue txid': [{ ...forged.asset, id: CLAW.assetId, issue_txid: CLAW.issueTxid }, /issuance commitment does not derive asset ID|contract hash mismatch/],
    'forged contract under the real contract hash': [{ ...CLAW.asset, contract: forged.contract, policy_pub: ATTACKER_X }, /contract hash mismatch/],
    'real contract with forged policy metadata': [{ ...CLAW.asset, policy_pub: ATTACKER_X }, /contradicts committed policy_pub/],
    'real contract with forged issuer metadata': [{ ...CLAW.asset, issuer_pub: ATTACKER_X }, /contradicts committed issuer_pub/],
    'real contract with the clawback flag flipped': [{ ...CLAW.asset, clawback: false }, /contradicts committed clawback/],
    'record for another asset': [{ ...PLAIN.asset }, /does not match request|contract hash mismatch|issuance commitment/],
    'record with another issuance transaction': [{ ...CLAW.asset, issue_txid: PLAIN.issueTxid }, /issuance commitment does not derive asset ID/],
    'record with no contract': [{ ...CLAW.asset, contract: undefined }, /missing or invalid enclave contract/],
  };
  for (const [name, [record, why]] of Object.entries(variants)) {
    await boot(MNEMONIC_A, () => srv.assets.set(CLAW.assetId, record));
    assert.ok(!openamp.assets()[CLAW.assetId], name + ': not listed');
    // The server's enclave is consistent with its forged keys, so only the issuance can refuse it.
    srv.address = () => honestAddress(openamp.xonly(), CLAW.assetId, { policyX: ATTACKER_X, sibling: clawSiblingOf(issuerX, ATTACKER_X) });
    await assert.rejects(() => openamp.depositAddress(CLAW.assetId), why, name);
  }
});

test('receive: an explorer that does not know the issuance, or shows another, fails closed', async () => {
  const honest = () => honestAddress(openamp.xonly(), CLAW.assetId);
  await boot(MNEMONIC_A, () => srv.txs.delete(CLAW.issueTxid));
  srv.address = honest;
  await assert.rejects(() => openamp.depositAddress(CLAW.assetId), /issuance transaction unavailable|explorer lookup failed/);
  // An issuance that names another contract hash cannot back this asset.
  const swapped = JSON.parse(JSON.stringify(CLAW.tx));
  swapped.vin[0].issuance.contract_hash = PLAIN.contractHash;
  await boot(MNEMONIC_A, () => srv.txs.set(CLAW.issueTxid, swapped));
  srv.address = honest;
  await assert.rejects(() => openamp.depositAddress(CLAW.assetId), /issuance commitment does not derive asset ID/);
  // A reissuance is not the issuance.
  const re = JSON.parse(JSON.stringify(CLAW.tx));
  re.vin[0].issuance.is_reissuance = true;
  await boot(MNEMONIC_A, () => srv.txs.set(CLAW.issueTxid, re));
  srv.address = honest;
  await assert.rejects(() => openamp.depositAddress(CLAW.assetId), /issuance commitment does not derive asset ID/);
  // The honest issuance is accepted afterwards: a failure is not cached.
  srv.txs.set(CLAW.issueTxid, CLAW.tx);
  assert.ok(await openamp.depositAddress(CLAW.assetId));
});

test('receive: an OpenDAMP asset is refused (this flow never signs for it)', async () => {
  const damp = makeIssuance({ policyX: POLICY_X, issuerX, clawback: true, name: 'Damp', spendTxid: '13'.repeat(32), vout: 0, extra: { enforcement: 'damp' } });
  await boot(MNEMONIC_A, () => { srv.assets.set(damp.assetId, damp.asset); srv.txs.set(damp.issueTxid, damp.tx); });
  srv.address = () => honestAddress(openamp.xonly(), CLAW.assetId);
  await assert.rejects(() => openamp.depositAddress(damp.assetId), /OpenDAMP covenant assets are not supported/);
  // A record the server flags as DAMP (even a real asset) is refused the same way.
  await boot(MNEMONIC_A, () => srv.assets.set(CLAW.assetId, { ...CLAW.asset, enforcement: 'damp' }));
  srv.address = () => honestAddress(openamp.xonly(), CLAW.assetId);
  await assert.rejects(() => openamp.depositAddress(CLAW.assetId), /OpenDAMP covenant assets are not supported/);
});

test('listing: an asset whose issuance does not verify is not listed, and the keys listed are the committed ones', async () => {
  await boot(MNEMONIC_A, () => {
    srv.list = [
      { id: CLAW.assetId, ticker: 'RUSD', policy_pub: ATTACKER_X, clawback: false },
      { id: PLAIN.assetId, ticker: 'EVIL', policy_pub: ATTACKER_X, issuer_pub: ATTACKER_X, clawback: true },
      { id: '77'.repeat(32), ticker: 'GHOST' },
    ];
    srv.assets.set(PLAIN.assetId, { ...PLAIN.asset, policy_pub: ATTACKER_X });
  });
  const listed = openamp.assets();
  assert.deepEqual(Object.keys(listed), [CLAW.assetId], 'the unverifiable and the unknown are dropped');
  assert.equal(listed[CLAW.assetId].policy_pub, POLICY_X, 'the committed policy key replaces the listed one');
  assert.equal(listed[CLAW.assetId].clawback, true, 'the committed clawback replaces the listed one');
  assert.equal(listed[CLAW.assetId].issuer_pub, issuerX);
  await openamp.refreshBalances();
  assert.deepEqual(Object.keys(openamp.balancesMap()), [CLAW.assetId], 'no balance is read for a dropped asset');
});

// ── transfer drafts ─────────────────────────────────────────────────────────────────────────────────

const PREV = '22'.repeat(32), PREV_FEE = '24'.repeat(32), PREV_HOLDER = '23'.repeat(32);
function serveCoins(mySpk, holderSpk = '5120' + '99'.repeat(32)) {
  srv.txs.set(PREV, { vout: [{ asset: CLAW.assetId, value: 5000, scriptpubkey: mySpk }] });
  srv.txs.set(PREV_FEE, { vout: [{ asset: FEE_ASSET, value: 1500, scriptpubkey: '5120' + '88'.repeat(32) }] });
  srv.txs.set(PREV_HOLDER, { vout: [{ asset: CLAW.assetId, value: 5000, scriptpubkey: holderSpk }] });
}
// A draft: 2500 to the recipient, the rest back, the fee in the other asset.
function draftFor(mySpk, recipientSpk, leaf, control) {
  const tx = explicitTx([{ txid: PREV, vout: 0 }, { txid: PREV_FEE, vout: 0 }], [
    { asset: CLAW.assetId, value: 2500n, script: recipientSpk },
    { asset: CLAW.assetId, value: 2500n, script: mySpk },
    { asset: FEE_ASSET, value: 500n, script: '' },
    { asset: FEE_ASSET, value: 1000n, script: '5120' + '88'.repeat(32) },
  ]);
  const prevouts = [{ asset: CLAW.assetId, value: 5000n, script: mySpk }, { asset: FEE_ASSET, value: 1500n, script: '5120' + '88'.repeat(32) }];
  const sighash = lwk.enclaveSighash(tx, 0, prevouts, leaf, control, engine.getNetwork().genesisBlockHash());
  return { id: 'draft-1', tx, to_sign: [{ input: 0, sighash }], convert_atoms: 0 };
}
const recipientAid = () => lwk.openampComputeAid([RECIPIENT_X]);
function serveTransferWorld() {
  const mine = enclave(openamp.xonly(), POLICY_X, siblingFor(CLAW.assetId));
  const rec = enclave(RECIPIENT_X, POLICY_X, siblingFor(CLAW.assetId));
  srv.aidOf.set(recipientAid(), RECIPIENT_X);
  serveCoins(mine.script);
  srv.nextDraft = draftFor(mine.script, rec.script, mine.leaf, mine.control);
  return { mine, rec };
}

test('transfer: a draft verified against the issuance-committed enclave is accepted and signs the local digest', async () => {
  await boot();
  serveTransferWorld();
  const prep = await openamp.prepareTransfer(CLAW.assetId, recipientAid(), '2500');
  assert.equal(prep.review.assetId, CLAW.assetId);
  assert.deepEqual(prep.review.netDeltas, [{ asset: CLAW.assetId, delta: '-2500' }]);
  openamp.dropTransfer(prep.id);
  serveHonest([CLAW, PLAIN]);
});

test('transfer: a policy server whose enclave has a wrong policy key is refused before any digest', async () => {
  await boot();
  serveTransferWorld();
  srv.address = (aid, assetId) => honestAddress(srv.aidOf.get(aid), assetId, aid === openamp.aid() ? { policyX: ATTACKER_X } : {});
  await assert.rejects(() => openamp.prepareTransfer(CLAW.assetId, recipientAid(), '2500'), /policy key does not match asset/);
  serveHonest([CLAW, PLAIN]);
});

test('transfer: an omitted or wrong clawback leaf in the sender enclave is refused', async () => {
  await boot();
  serveTransferWorld();
  for (const sibling of ['', clawSiblingOf(ATTACKER_X, POLICY_X)]) {
    srv.address = (aid, assetId) => honestAddress(srv.aidOf.get(aid), assetId, aid === openamp.aid() ? { sibling } : {});
    await assert.rejects(() => openamp.prepareTransfer(CLAW.assetId, recipientAid(), '2500'), /clawback leaf does not match asset/);
  }
  serveHonest([CLAW, PLAIN]);
});

test('transfer: a colluding asset record and enclave (forged contract) is refused', async () => {
  const forged = makeIssuance({ policyX: ATTACKER_X, issuerX, clawback: true, name: 'Bond <A> & co' });
  await boot(MNEMONIC_A, () => srv.assets.set(CLAW.assetId, { ...forged.asset, id: CLAW.assetId, issue_txid: CLAW.issueTxid }));
  const { mine } = serveTransferWorld();
  const e = enclave(openamp.xonly(), ATTACKER_X, clawSiblingOf(issuerX, ATTACKER_X));
  srv.nextDraft = draftFor(e.script, mine.script, e.leaf, e.control);
  srv.address = (aid) => ({ user_pubkey: srv.aidOf.get(aid), script_pubkey: e.script, transfer_leaf: e.leaf, transfer_control: e.control });
  serveCoins(e.script);
  await assert.rejects(() => openamp.prepareTransfer(CLAW.assetId, recipientAid(), '2500'), /issuance commitment does not derive asset ID|contract hash mismatch/);
  serveHonest([CLAW, PLAIN]);
});

test('transfer: a recipient enclave built on another policy key is refused', async () => {
  await boot();
  serveTransferWorld();
  const forgedRec = enclave(RECIPIENT_X, ATTACKER_X, siblingFor(CLAW.assetId));
  srv.address = (aid, assetId) => aid === recipientAid()
    ? { user_pubkey: RECIPIENT_X, script_pubkey: forgedRec.script, transfer_leaf: forgedRec.leaf, transfer_control: forgedRec.control }
    : honestAddress(srv.aidOf.get(aid), assetId);
  // The sender's draft pays the forged script; the wallet derives the recipient's from the committed keys.
  srv.nextDraft = draftFor(enclave(openamp.xonly(), POLICY_X, siblingFor(CLAW.assetId)).script, forgedRec.script,
    enclave(openamp.xonly(), POLICY_X, siblingFor(CLAW.assetId)).leaf, enclave(openamp.xonly(), POLICY_X, siblingFor(CLAW.assetId)).control);
  await assert.rejects(() => openamp.prepareTransfer(CLAW.assetId, recipientAid(), '2500'), /verified recipient|script_pubkey does not match/);
  serveHonest([CLAW, PLAIN]);
});

test('transfer: an input spending a script that is not the verified enclave is refused', async () => {
  await boot();
  const { mine, rec } = serveTransferWorld();
  serveCoins('5120' + 'ab'.repeat(32));
  await assert.rejects(() => openamp.prepareTransfer(CLAW.assetId, recipientAid(), '2500'), /prevout script does not match your enclave script/);
  void mine; void rec;
  serveHonest([CLAW, PLAIN]);
});

test('spend: a site-built spend is verified against the committed enclave, and a clawback only by the issuer', async () => {
  await boot();
  const mine = enclave(openamp.xonly(), POLICY_X, siblingFor(CLAW.assetId));
  const holder = enclave(HOLDER_X, POLICY_X, siblingFor(CLAW.assetId));
  const holderAid = lwk.openampComputeAid([HOLDER_X]);
  srv.aidOf.set(holderAid, HOLDER_X);
  serveCoins(mine.script, holder.script);
  const sweep = explicitTx([{ txid: PREV_HOLDER, vout: 0 }], [{ asset: CLAW.assetId, value: 4500n, script: mine.script }, { asset: CLAW.assetId, value: 500n, script: '' }]);
  const claw = (extra = {}) => openamp.prepareSpend({ asset: CLAW.assetId, tx: sweep, toSign: [{ input: 0, pubkey: openamp.xonly() }], leaf: 'claw', fromAid: holderAid, ...extra });

  // Honest: accepted.
  const ok = await claw();
  assert.equal(ok.review.leaf, 'claw');
  assert.deepEqual(openamp.completeSpend(ok.id).sigs['0'].length, 128);

  // A claw leaf under a different issuer key, or a control block that is not the holder's tree.
  const addr = honestAddress(HOLDER_X, CLAW.assetId);
  srv.address = (aid, assetId) => aid === holderAid ? { ...addr, claw_leaf: '20' + ATTACKER_X + 'ad20' + POLICY_X + 'ac' } : honestAddress(srv.aidOf.get(aid), assetId);
  await assert.rejects(() => claw(), /clawback leaf does not match the asset's committed contract/);
  srv.address = (aid, assetId) => aid === holderAid ? { ...addr, claw_control: addr.claw_control.slice(0, -2) + '00' } : honestAddress(srv.aidOf.get(aid), assetId);
  await assert.rejects(() => claw(), /clawback leaf does not match the asset's committed contract/);
  // A holder key the account id does not commit to.
  srv.address = (aid, assetId) => aid === holderAid ? { ...addr, user_pubkey: ATTACKER_X } : honestAddress(srv.aidOf.get(aid), assetId);
  await assert.rejects(() => claw(), /holder key could not be verified|does not commit/);
  // An input that is not the holder's verified enclave output.
  serveHonest([CLAW, PLAIN]);
  serveCoins(mine.script, '5120' + 'cd'.repeat(32));
  await assert.rejects(() => claw(), /prevout script does not match the verified enclave script/);
  // An asset that discloses no clawback has no claw leaf.
  serveHonest([CLAW, PLAIN]);
  serveCoins(mine.script, holder.script);
  const plainSweep = explicitTx([{ txid: PREV_HOLDER, vout: 0 }], [{ asset: PLAIN.assetId, value: 4500n, script: mine.script }]);
  await assert.rejects(() => openamp.prepareSpend({ asset: PLAIN.assetId, tx: plainSweep, toSign: [{ input: 0 }], leaf: 'claw', fromAid: holderAid }), /discloses no clawback/);

  // Another wallet is not the issuer: it cannot sweep.
  await openWallet(MNEMONIC_B);
  assert.equal(await openamp.oampInit(), true);
  const mineB = enclave(openamp.xonly(), POLICY_X, siblingFor(CLAW.assetId));
  serveCoins(mineB.script, holder.script);
  await assert.rejects(() => claw(), /only the asset issuer can sweep/);
  serveHonest([CLAW, PLAIN]);
});

test('spend: a site transfer is accepted only for the derived enclave, and change is classified by that script', async () => {
  await boot();
  const mine = enclave(openamp.xonly(), POLICY_X, siblingFor(CLAW.assetId));
  const rec = enclave(RECIPIENT_X, POLICY_X, siblingFor(CLAW.assetId));
  const derived = openamp.deriveEnclave(mine.leaf, mine.control, openamp.xonly());
  assert.equal(derived.script, mine.script);
  srv.aidOf.set(recipientAid(), RECIPIENT_X);
  serveCoins(mine.script);
  const tx = explicitTx([{ txid: PREV, vout: 0 }], [
    { asset: CLAW.assetId, value: 2500n, script: rec.script },
    { asset: CLAW.assetId, value: 2500n, script: mine.script },
    { asset: FEE_ASSET, value: 500n, script: '' },
  ]);
  const ask = () => openamp.prepareSpend({
    asset: CLAW.assetId, tx, toSign: [{ input: 0, pubkey: openamp.xonly() }], leaf: 'transfer',
  });
  const ok = await ask();
  assert.equal(ok.review.leaf, 'transfer');
  assert.equal(ok.review.change, 1, 'the output paying the derived script is change');
  assert.deepEqual(ok.review.netDeltas, [{ asset: CLAW.assetId, delta: '-2500' }]);
  assert.deepEqual(ok.review.leaving.map((o) => o.value), ['2500']);
  openamp.completeSpend(ok.id);

  const addr = honestAddress(openamp.xonly(), CLAW.assetId);
  srv.address = (aid, assetId) => aid === openamp.aid()
    ? { ...addr, script_pubkey: rec.script }
    : honestAddress(srv.aidOf.get(aid), assetId);
  await assert.rejects(ask, /script_pubkey does not match/);

  const forged = enclave(ATTACKER_X, POLICY_X, siblingFor(CLAW.assetId));
  srv.address = (aid, assetId) => aid === openamp.aid()
    ? { ...addr, transfer_leaf: forged.leaf, transfer_control: forged.control, script_pubkey: forged.script }
    : honestAddress(srv.aidOf.get(aid), assetId);
  await assert.rejects(ask, /does not commit to your enclave pubkey/);

  serveCoins(rec.script);
  srv.address = (aid, assetId) => honestAddress(srv.aidOf.get(aid), assetId);
  await assert.rejects(ask, /prevout script does not match/);
  serveHonest([CLAW, PLAIN]);
});

test('spend: the site co-sign derives its script and does not take script_pubkey as the change script', () => {
  const src = readFileSync(ROOT + 'src/openamp.js', 'utf8');
  const body = src.slice(src.indexOf('export async function prepareSpend'), src.indexOf('export function completeSpend'));
  assert.match(body, /deriveEnclave\(ownAddr\.transfer_leaf, ownAddr\.transfer_control, OAMP_XONLY\)/);
  assert.match(body, /deriveEnclave\(spendAddr\.claw_leaf, spendAddr\.claw_control, verified\.issuer_pub\)/);
  assert.match(body, /decodeEnclaveSpend\(txHex, prevouts, \[myScript\]\)/);
  assert.doesNotMatch(body, /myScript = [^\n]*script_pubkey/);
});

// ── identity cleanup ────────────────────────────────────────────────────────────────────────────────

test('reset: a lock drops the identity, assets, balances, user record, pending reviews and verified contracts', async () => {
  await boot();
  await openamp.refreshBalances();
  assert.ok(openamp.aid() && openamp.xonly(), 'identity cached');
  assert.deepEqual(openamp.balancesMap()[CLAW.assetId], '5000');
  assert.ok(openamp.assets()[CLAW.assetId]);
  assert.ok(openamp.userRecord());
  serveTransferWorld();
  const prep = await openamp.prepareTransfer(CLAW.assetId, recipientAid(), '2500');
  const hitsBefore = srv.hits.asset;
  await openamp.depositAddress(CLAW.assetId);
  assert.equal(srv.hits.asset, hitsBefore, 'the verified contract is cached while the wallet is open');

  openamp.resetOpenamp();
  assert.equal(openamp.aid(), '');
  assert.equal(openamp.xonly(), '');
  assert.deepEqual(openamp.assets(), {});
  assert.deepEqual(openamp.balancesMap(), {});
  assert.deepEqual(openamp.legacyBalancesMap(), {});
  assert.equal(openamp.userRecord(), null);
  await assert.rejects(() => openamp.completeTransfer(prep.id), /review expired/);
  assert.throws(() => openamp.completeSpend('s1.1'), /review expired/);
  await assert.rejects(() => openamp.depositAddress(CLAW.assetId), /identity is not registered/);
  assert.throws(() => openamp.prepareSupervision({ kind: 'pause', asset: CLAW.assetId }), /wallet is locked/);

  // After unlocking again the contract is verified afresh against the chain.
  serveHonest([CLAW, PLAIN]);
  assert.equal(await openamp.oampInit(), true);
  openamp.resetOpenamp();
  srv.hits.asset = 0;
  assert.equal(await openamp.oampInit(), true);
  assert.ok(srv.hits.asset > 0, 'the asset record is fetched and re-verified after the reset');
});

test('reset: a slow read of the wallet that was open cannot write its balances back after the reset', async () => {
  await boot();
  let release; srv.holdBalance = new Promise((r) => { release = r; });
  const pending = openamp.refreshBalances();
  openamp.resetOpenamp();
  release(); srv.holdBalance = null;
  await pending;
  assert.deepEqual(openamp.balancesMap(), {});
  assert.deepEqual(openamp.legacyBalancesMap(), {});
  // Likewise an init that was in flight.
  engine.closeWallet();
  await engine.openFromPhrase(MNEMONIC_A);
  const init = openamp.oampInit();
  openamp.resetOpenamp();
  assert.equal(await init, false);
  assert.equal(openamp.aid(), '');
  assert.deepEqual(openamp.assets(), {});
});

test('switch: another wallet never reads the previous wallet\'s identity, assets or balances, even when its own init fails', async () => {
  const aidA = await boot(MNEMONIC_A);
  await openamp.refreshBalances();
  const xonlyA = openamp.xonly();
  assert.deepEqual(openamp.balancesMap()[CLAW.assetId], '5000');

  // Another wallet is opened without anyone calling reset; the policy server is down for it.
  engine.closeWallet();
  await engine.openFromPhrase(MNEMONIC_B);
  srv.initFails = true;
  assert.equal(await openamp.oampInit(), false);
  srv.initFails = false;
  assert.equal(openamp.aid(), '', 'no account id of wallet A');
  assert.notEqual(openamp.xonly(), xonlyA);
  assert.deepEqual(openamp.balancesMap(), {}, 'no balances of wallet A');
  assert.deepEqual(openamp.assets(), {});
  assert.equal(openamp.userRecord(), null);
  await assert.rejects(() => openamp.depositAddress(CLAW.assetId), /identity is not registered/);

  // And when it does register, it is its own identity.
  assert.equal(await openamp.oampInit(), true);
  assert.notEqual(openamp.aid(), aidA);
  assert.equal(openamp.aid(), lwk.openampComputeAid([openamp.xonly()]));
  const addrB = await openamp.depositAddress(CLAW.assetId);
  assert.equal(addrB, bech32mAddress('tex', enclave(openamp.xonly(), POLICY_X, siblingFor(CLAW.assetId)).program));
});

test('reset: an older init that fails after a newer wallet registered leaves the new identity intact', async () => {
  await openWallet(MNEMONIC_A);
  let fail; srv.holdUsers = new Promise((r) => { fail = r; });
  const older = openamp.oampInit();
  await new Promise((r) => setTimeout(r, 0));
  openamp.resetOpenamp();
  assert.equal(await openamp.oampInit(), true);
  const aid = openamp.aid();
  assert.ok(aid);
  fail(true);
  assert.equal(await older, false);
  assert.equal(openamp.aid(), aid, 'the stale failure did not clear the new OAMP_AID');
  assert.equal(openamp.xonly(), engine.getSigner().openampXonlyPubkey());
});

test('reset: a transfer completing after its wallet was reset or removed writes nothing to the transfer log', async () => {
  await boot();
  serveTransferWorld();
  await stSet('local', 'ext.oampTransfers', []);
  const prep = await openamp.prepareTransfer(CLAW.assetId, recipientAid(), '2500');
  let release; srv.holdComplete = new Promise((r) => { release = r; });
  const pending = openamp.completeTransfer(prep.id);
  await new Promise((r) => setTimeout(r, 0));
  openamp.resetOpenamp();
  await openamp.clearTransferHistory();
  release();
  assert.equal((await pending).txid, 'ab'.repeat(32), 'the broadcast result is still returned');
  assert.deepEqual(await openamp.transferHistory(), [], 'but not logged into the next wallet\'s history');
  serveHonest([CLAW, PLAIN]);
});

test('destroy: the wallet\'s transfer log goes with it', async () => {
  await stSet('local', 'ext.oampTransfers', [{ asset: CLAW.assetId, atoms: '1', txid: 'aa' }]);
  assert.equal((await stGet('local', 'ext.oampTransfers')).length, 1);
  await openamp.clearTransferHistory();
  assert.deepEqual(await openamp.transferHistory(), []);
});

test('background: lock, a new wallet and a removal each reset the enclave identity before anything awaits it', () => {
  const src = readFileSync(ROOT + 'background.js', 'utf8');
  const body = (start, endMarker) => {
    const a = src.indexOf(start);
    assert.ok(a > 0, start);
    return src.slice(a, src.indexOf(endMarker, a));
  };
  const lock = body('async function doLock()', '\nchrome.alarms.onAlarm');
  assert.ok(lock.includes('openamp.resetOpenamp()'));
  assert.ok(lock.indexOf('openamp.resetOpenamp()') < lock.indexOf('await vaultLock()'), 'reset runs before the first await');
  assert.ok(lock.lastIndexOf('openamp.resetOpenamp()') > lock.indexOf('engine.closeWallet()'), 'and again once the engine is closed');

  const create = body("'create': async", "'unlock': async");
  assert.ok(create.indexOf('openamp.resetOpenamp()') > 0);
  assert.ok(create.indexOf('openamp.resetOpenamp()') < create.indexOf('engine.openFromPhrase'), 'reset before the new wallet opens');
  assert.ok(create.includes('openamp.clearTransferHistory()'));

  const remove = body("'removeWallet': async", "'setMode'");
  assert.ok(remove.indexOf('openamp.resetOpenamp()') > 0);
  assert.ok(remove.indexOf('openamp.resetOpenamp()') < remove.indexOf('vaultDestroy'), 'reset before the vault is destroyed');
  assert.ok(remove.indexOf('openamp.clearTransferHistory()') > remove.indexOf('vaultDestroy'));
});

test('no vendored file is edited by the enclave verification (the verifier is the web wallet\'s)', () => {
  const src = readFileSync(ROOT + 'src/openamp.js', 'utf8');
  assert.match(src, /from '\.\.\/vendor\/oamp-enclave\.js'/);
  assert.ok(!/function oampDeriveEnclave|function oampBuildEnclaveScript/.test(src), 'derivations are the vendored ones, not local copies');
  for (const name of ['verifyEnclave', 'verifyEnclaveAddress', 'makeVerifiedAssetCache']) assert.ok(src.includes(name), name + ' is used');
});

void sha256;
