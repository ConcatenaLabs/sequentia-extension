// A Lightning pay shows the decoded invoice and binds the node to that reading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import './regtest/sw-stubs.mjs';
import { secp256k1, sha256 } from '../vendor/btc.js';
import { decodeBolt11 } from '../vendor/bolt11.js';
import {
  readPayableInvoice, invoiceApprovalRows, invoiceKindMismatch, nodePayArgs, routingFeeCapMsat,
} from '../src/ln-invoice.js';
import { payInvoice } from '../src/ln.js';
import { anyPendingApproval, decideApproval } from '../src/approvals.js';
import * as perms from '../src/permissions.js';
import { handleDappRequest } from '../src/provider-router.js';

const PRIV = Buffer.from('e126f68f7eafcc8b74f54d269fe206be715000f94dac067d1c04a8ca3b2db734', 'hex');
const PUB = Buffer.from(secp256k1.getPublicKey(PRIV, true)).toString('hex');
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const OFFICIAL = 'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp';
const ASSET = 'd024f89a8119d84ecf31fcabc87bc94e2b7d7966bc47dfb76b6237e75f2defdb';
const OTHER_PUB = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = (((chk & 0x1ffffff) << 5) ^ v) >>> 0;
    for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk = (chk ^ GEN[i]) >>> 0;
  }
  return chk;
}
function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0;
  const ret = [];
  const maxv = (1 << to) - 1;
  for (const value of data) {
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      ret.push((acc >> bits) & maxv);
    }
  }
  if (pad && bits) ret.push((acc << (to - bits)) & maxv);
  return ret;
}
function bytesToGroups(bytes) { return convertBits(bytes, 8, 5, true); }
function pushBits(groups, value, nbits) {
  let v = BigInt(value);
  for (let i = nbits - 5; i >= 0; i -= 5) groups.push(Number((v >> BigInt(i)) & 31n));
}
function minimalGroups(n) {
  n = BigInt(n);
  if (n === 0n) return [0];
  const g = [];
  while (n > 0n) { g.push(Number(n & 31n)); n >>= 5n; }
  return g.reverse();
}
function tag(groups, type, dataGroups) {
  groups.push(type & 31, (dataGroups.length >> 5) & 31, dataGroups.length & 31, ...dataGroups);
}
function checksum(hrp, data) {
  const chk = [];
  for (const c of hrp) chk.push(c.charCodeAt(0) >> 5);
  chk.push(0);
  for (const c of hrp) chk.push(c.charCodeAt(0) & 31);
  const mod = polymod(chk.concat(data, [0, 0, 0, 0, 0, 0])) ^ 1;
  const ret = [];
  for (let i = 0; i < 6; i++) ret.push((mod >>> (5 * (5 - i))) & 31);
  return ret;
}
function encode(hrp, groups) {
  return hrp + '1' + groups.concat(checksum(hrp, groups)).map((g) => CHARSET[g]).join('');
}

// A signed invoice. `amount` is the HRP amount (`''` for amountless, `'2500u'`, `'10p'`).
function invoice(opts = {}) {
  const {
    network = 'bc', amount = '2500u', timestamp = 1_700_000_000, description = 'coffee',
    descriptionHash = null, payee = PUB, expiry = 3600, minCltv = null, asset = null,
    paymentHash = '11'.repeat(32), both = false, sigTweak = null, extraGroups = null,
  } = opts;
  const hrp = 'ln' + network + amount;
  const groups = [];
  pushBits(groups, timestamp, 35);
  tag(groups, 1, bytesToGroups(Buffer.from(paymentHash, 'hex')));
  if (description != null) tag(groups, 13, bytesToGroups(new TextEncoder().encode(description)));
  if (descriptionHash || both) tag(groups, 23, bytesToGroups(Buffer.from(descriptionHash || '22'.repeat(32), 'hex')));
  if (payee) tag(groups, 19, bytesToGroups(Buffer.from(payee, 'hex')));
  if (expiry != null) tag(groups, 6, minimalGroups(expiry));
  if (minCltv != null) tag(groups, 24, minimalGroups(minCltv));
  if (asset) tag(groups, 29, bytesToGroups(Buffer.from(asset, 'hex')));
  if (extraGroups) groups.push(...extraGroups);
  const body = new Uint8Array(convertBits(groups, 5, 8, true));
  const msg = new Uint8Array(hrp.length + body.length);
  msg.set(new TextEncoder().encode(hrp), 0);
  msg.set(body, hrp.length);
  const rec = secp256k1.sign(sha256(msg), PRIV, { format: 'recovered', prehash: false, lowS: true });
  let sig = new Uint8Array(65);
  sig.set(rec.subarray(1), 0);
  sig[64] = rec[0];
  if (sigTweak) sig = sigTweak(sig);
  groups.push(...bytesToGroups(sig));
  return encode(hrp, groups);
}

function highS(sig) {
  const s = N - BigInt('0x' + Buffer.from(sig.subarray(32, 64)).toString('hex'));
  const out = new Uint8Array(sig);
  out.set(Buffer.from(s.toString(16).padStart(64, '0'), 'hex'), 32);
  out[64] = sig[64] ^ 1;
  return out;
}

const NOW = 1_700_000_100;
const fresh = () => invoice({ timestamp: NOW - 10, description: 'for the tab' });

test('the BOLT11 example recovers its payee, amount and description, and is expired now', () => {
  const live = readPayableInvoice(OFFICIAL, 1496314658);
  assert.equal(live.payee, '03e7156ae33b0a208d0744199163177e909e80176e55d97a2f221ede0f934dd9ad');
  assert.equal(live.amountMsat, 250000000n);
  assert.equal(live.description, '1 cup coffee');
  assert.equal(live.kind, 'BTC');
  assert.equal(live.paymentHash, '0001020304050607080900010203040506070809000102030405060708090102');
  assert.equal(live.minFinalCltv, 18);
  assert.equal(live.expiresAt, 1496314718);
  const rows = invoiceApprovalRows(live, { ticker: 'BTC', precision: 8 });
  assert.deepEqual(rows, [
    ['Amount', '0.0025 BTC (250000000 msat)'],
    ['Payee', live.payee],
    ['Description', '1 cup coffee'],
    ['Expiry', '2017-06-01T10:58:38.000Z'],
    ['Routing fee at most', '0.0000125 BTC (1250000 msat)'],
  ]);
  assert.throws(() => readPayableInvoice(OFFICIAL, 1496314718), /this invoice expired at 2017-06-01T10:58:38.000Z/);
  assert.equal(PUB, live.payee);
});

test('amountless, zero, sub-msat, oversized, expired and malformed invoices are refused', () => {
  const at = NOW;
  assert.throws(() => readPayableInvoice(invoice({ amount: '', timestamp: at - 10 }), at), /does not name an amount/);
  assert.throws(() => readPayableInvoice(invoice({ amount: '0', timestamp: at - 10 }), at), /does not name an amount/);
  assert.throws(() => readPayableInvoice(invoice({ amount: '1p', timestamp: at - 10 }), at), /does not name an amount/);
  assert.throws(() => readPayableInvoice(invoice({ amount: '100000', timestamp: at - 10 }), at), /too large to pay exactly/);
  assert.throws(() => readPayableInvoice(invoice({ timestamp: at - 120, expiry: 60 }), at), /expired at/);
  assert.throws(() => readPayableInvoice('lnbc1not-an-invoice', at), /not an invoice this wallet can pay/);
  assert.throws(() => readPayableInvoice(OFFICIAL.slice(0, -1), at), /checksum/);
  assert.throws(() => readPayableInvoice(invoice({ both: true, timestamp: at - 10 }), at), /both a description and a description hash/);
  assert.throws(() => readPayableInvoice(invoice({ payee: OTHER_PUB, timestamp: at - 10 }), at), /does not match its payee/);
  assert.throws(() => readPayableInvoice(invoice({ timestamp: at - 10, sigTweak: highS }), at), /not low-s/);
  assert.throws(() => readPayableInvoice(invoice({ payee: '03', timestamp: at - 10 }), at), /malformed payee/);
  // High-s without an explicit payee tag is valid under BOLT11.
  const noNHighS = readPayableInvoice(invoice({ payee: null, timestamp: at - 10, sigTweak: highS }), at);
  assert.equal(noNHighS.payee, PUB);
  // Truncated tagged field (declared length exceeds remaining data) and trailing incomplete tag header are refused.
  assert.throws(() => readPayableInvoice(invoice({ timestamp: at - 10, extraGroups: [13, 0, 10, 1, 2] }), at), /malformed tagged field/);
  assert.throws(() => readPayableInvoice(invoice({ timestamp: at - 10, extraGroups: [13, 0] }), at), /malformed tagged field/);
});

test('a description hash, a missing description and a marked description are shown without refusing a payable invoice', () => {
  const hash = 'ab'.repeat(32);
  const hashed = readPayableInvoice(invoice({ description: null, descriptionHash: hash, timestamp: NOW - 10 }), NOW);
  assert.equal(hashed.description, null);
  assert.equal(hashed.descriptionHash, hash);
  assert.equal(invoiceApprovalRows(hashed, { ticker: 'BTC', precision: 8 })[2][0], 'Description hash');
  assert.equal(invoiceApprovalRows(hashed, { ticker: 'BTC', precision: 8 })[2][1], hash);
  const bare = readPayableInvoice(invoice({ description: null, timestamp: NOW - 10 }), NOW);
  assert.deepEqual(invoiceApprovalRows(bare, { ticker: 'BTC', precision: 8 })[2], ['Description', '(none)']);
  const marked = readPayableInvoice(invoice({ description: 'pay \u202E me', timestamp: NOW - 10 }), NOW);
  const shown = invoiceApprovalRows(marked, { ticker: 'BTC', precision: 8 })[2][1];
  assert.equal(shown.includes('\u202E'), false);
  assert.equal(shown.includes('\uFFFD'), true);
  assert.equal(marked.payee, PUB);
});

test('the node is bound to the decoded hash, amount, final CLTV and fee cap', () => {
  assert.equal(routingFeeCapMsat(1000n), 5000n);
  assert.equal(routingFeeCapMsat(250000000n), 1250000n);
  const tiny = readPayableInvoice(invoice({ amount: '10p', timestamp: NOW - 10, minCltv: 40, description: 'one msat' }), NOW);
  assert.equal(tiny.amountMsat, 1n);
  assert.deepEqual(nodePayArgs('node-key', 'inv', tiny), {
    node_key: 'node-key',
    bolt11: 'inv',
    wantHash: tiny.paymentHash,
    amountMsat: 1,
    maxFeeMsat: 5000,
    minFinalCltv: 40,
  });
  assert.equal(nodePayArgs('k', 'b', tiny).maxCltv, undefined);
  const seq = readPayableInvoice(invoice({
    network: 'tsqt', amount: '10u', asset: ASSET, timestamp: NOW - 10, description: 'seq',
  }), NOW);
  assert.equal(seq.kind, ASSET);
  assert.equal(invoiceKindMismatch(seq, 'BTC', (k) => k.slice(0, 8)), 'this invoice is paid in ' + ASSET.slice(0, 8) + ', not BTC; pay it from your ' + ASSET.slice(0, 8) + ' Lightning node');
  assert.equal(invoiceKindMismatch(seq, ASSET, (k) => k), null);
  const rows = invoiceApprovalRows(seq, { ticker: 'd024f89a…', precision: 0 });
  assert.equal(rows[0][1], '1000 d024f89a… (1000000 msat)');
});

test('payInvoice refuses a bad invoice before any network call, and asks the node with the bound arguments', async () => {
  let calls = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { calls++; throw new Error('network'); };
  try {
    await assert.rejects(() => payInvoice({ kind: 'BTC', bolt11: invoice({ amount: '' }) }), /does not name an amount/);
    await assert.rejects(() => payInvoice({ kind: 'BTC', bolt11: invoice({ timestamp: 1_500_000_000, expiry: 60 }) }), /expired at/);
    await assert.rejects(() => payInvoice({ kind: 'BTC', bolt11: 'not-an-invoice' }), /not an invoice this wallet can pay/);
    const liveSeq = invoice({ network: 'tsqt', amount: '10u', asset: ASSET, timestamp: Math.floor(Date.now() / 1000) - 30 });
    await assert.rejects(() => payInvoice({ kind: 'BTC', bolt11: liveSeq }), /paid in/);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = orig;
  }
  const src = readFileSync(new URL('../src/ln.js', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('export async function payInvoice'), src.indexOf('export async function moveToLightning'));
  const readAt = body.indexOf('readPayableInvoice(bolt11)');
  const connectAt = body.indexOf('connectOwnNode');
  assert.ok(readAt >= 0 && readAt < connectAt);
  assert.match(body, /seqlnNodePay\(nodePayArgs\(node_key, bolt11, parsed\)\)/);
  assert.doesNotMatch(body, /seqlnNodePay\(\{\s*node_key,\s*bolt11\s*\}\)/);
  assert.equal(decodeBolt11(fresh()).ok, true);
});

function renderApproval(pendingApproval) {
  function makeEl() {
    return {
      className: '', textContent: '', style: {}, children: [],
      classList: { toggle() {}, contains() { return false; } },
      appendChild(child) { this.children.push(child); return child; },
      addEventListener() {},
    };
  }
  const byId = new Map();
  for (const id of ['unlockCard', 'reqCard', 'noneCard', 'reqTitle', 'reqOrigin', 'reqText', 'reqDetail', 'reqStatus', 'btnUnlock', 'unlockErr', 'pw', 'btnApprove', 'btnReject']) {
    byId.set(id, makeEl());
  }
  let done;
  const loaded = new Promise((r) => { done = r; });
  const ctx = vm.createContext({
    URLSearchParams, console,
    location: { search: '?id=' + encodeURIComponent(pendingApproval.id) },
    document: { getElementById: (id) => byId.get(id), createElement: () => makeEl() },
    window: { close() {} },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage(msg, cb) {
          cb({ ok: true, result: { approval: pendingApproval, unlocked: true } });
          queueMicrotask(done);
        },
      },
      tabs: { getCurrent() {} },
    },
  });
  vm.runInContext(readFileSync(new URL('../approval/approval.js', import.meta.url), 'utf8'), ctx);
  return loaded.then(() => byId.get('reqDetail').children
    .filter((c) => c.className === 'kv')
    .map((c) => [c.children[0].textContent, c.children[1].textContent]));
}

test('payInvoice approval shows the decoded payment and refuses the ones that must not be prompted', async () => {
  const origin = 'https://pay.example';
  await perms.grant(origin);
  const bolt11 = invoice({ timestamp: Math.floor(Date.now() / 1000) - 30, description: 'for the tab', minCltv: 22 });
  const inv = readPayableInvoice(bolt11);
  let calls = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { calls++; throw new Error('network'); };
  try {
    for (const [bad, re] of [
      [invoice({ amount: '', timestamp: Math.floor(Date.now() / 1000) }), /does not name an amount/],
      [invoice({ timestamp: 1_500_000_000, expiry: 60 }), /expired at/],
      ['lnbc1nope', /not an invoice this wallet can pay/],
      [invoice({ network: 'tsqt', amount: '10u', asset: ASSET, timestamp: Math.floor(Date.now() / 1000) - 5 }), /paid in/],
    ]) {
      await assert.rejects(() => handleDappRequest(origin, 'payInvoice', { bolt11: bad }), re);
      assert.equal(anyPendingApproval(), null);
    }
    const pending = handleDappRequest(origin, 'payInvoice', { bolt11 });
    await new Promise((r) => setTimeout(r, 0));
    const approval = anyPendingApproval();
    assert.equal(approval.method, 'payInvoice');
    assert.equal(approval.display.bolt11, bolt11);
    assert.deepEqual(approval.display.rows, invoiceApprovalRows(inv, { ticker: 'BTC', precision: 8 }));
    const rendered = await renderApproval(approval);
    assert.deepEqual(rendered, approval.display.rows);
    assert.equal(rendered[0][1], '0.0025 BTC (250000000 msat)');
    assert.equal(rendered[1][1], PUB);
    assert.equal(rendered[2][1], 'for the tab');
    assert.equal(rendered[3][0], 'Expiry');
    assert.match(rendered[4][1], /1250000 msat/);
    await decideApproval(approval.id, false);
    await assert.rejects(pending, { message: 'the user rejected the request' });
    assert.equal(calls, 0);

    const seqBolt = invoice({
      network: 'tsqt', amount: '10u', asset: ASSET,
      timestamp: Math.floor(Date.now() / 1000) - 5, description: 'seq pay',
    });
    const seqPending = handleDappRequest(origin, 'payInvoice', { bolt11: seqBolt, asset: ASSET });
    await new Promise((r) => setTimeout(r, 0));
    const seqApproval = anyPendingApproval();
    assert.equal(seqApproval.display.rows[0][1].includes('1000 '), true);
    assert.equal(seqApproval.display.rows[0][1].includes('1000000 msat'), true);
    assert.equal(seqApproval.display.rows[2][1], 'seq pay');
    await decideApproval(seqApproval.id, false);
    await assert.rejects(seqPending, { message: 'the user rejected the request' });
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = orig;
  }
});
