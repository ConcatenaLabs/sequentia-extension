// What a Lightning payment must show, and what the node is then bound to.
//
// vendor/bolt11.js reads the amount, payment hash, asset and expiry. It does not
// read the description or the payee, and a payment that only forwards the invoice
// string lets the node choose a different amount or fee than the one the person
// was shown. This module finishes that reading: it refuses an invoice that names
// no amount, has expired, or does not verify, and it names the payee the signature
// recovers. The routing fee cap is the one Core Lightning allows by default
// (half a percent, and at least 5000 msat), so an approved payment cannot be
// given a larger fee than that.

import { decodeBolt11 } from '../vendor/bolt11.js';
import { secp256k1, sha256 } from '../vendor/btc.js';
import { fmtAtoms, bytesToHex, hexToBytes } from './util.js';

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
// A Date can format instants out to about year 275760. Past that, show the unix time.
const MAX_DATE_SECS = 8_640_000_000_000n;
const BIDI_AND_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/gu;

// The most the node may add as a routing fee, in msat, for an invoice of `amountMsat`.
export function routingFeeCapMsat(amountMsat) {
  const share = amountMsat / 200n;
  return share > 5000n ? share : 5000n;
}

// Read an invoice the wallet is willing to pay. Throws before any node is contacted.
// `nowSec` is unix seconds; the default is the current time.
export function readPayableInvoice(bolt11, nowSec = Math.floor(Date.now() / 1000)) {
  const d = decodeBolt11(bolt11);
  if (!d.ok) throw new Error('not an invoice this wallet can pay: ' + d.error);
  const parts = splitInvoice(bolt11);
  const tagged = taggedFields(parts.vals);
  const descriptions = tagged.filter((f) => f.type === 13);
  const hashes = tagged.filter((f) => f.type === 23 && f.data.length === 52);
  const payees = tagged.filter((f) => f.type === 19);
  if (descriptions.length && hashes.length) {
    throw new Error('this invoice names both a description and a description hash; refusing to pay it');
  }
  let description = null;
  if (descriptions.length) {
    description = utf8FromGroups(descriptions[0].data);
    if (description == null) throw new Error('this invoice has a malformed description; refusing to pay it');
  }
  let namedPayee = null;
  if (payees.length) {
    const raw = payees[0].data.length === 53 ? bytesFromGroups(payees[0].data, 33) : null;
    namedPayee = raw ? bytesToHex(raw) : '';
    if (!raw || !/^0[23][0-9a-f]{64}$/.test(namedPayee)) {
      throw new Error('this invoice has a malformed payee; refusing to pay it');
    }
  }
  if (d.amountMsat == null || d.amountMsat <= 0n) {
    throw new Error('this invoice does not name an amount; refusing to pay it');
  }
  if (d.amountMsat > MAX_SAFE) throw new Error('this invoice amount is too large to pay exactly; refusing to pay it');
  const timestamp = readBits(parts.vals, 0, 7);
  const expiryField = tagged.find((f) => f.type === 6);
  const expiry = expiryField ? readGroups(expiryField.data) : 3600n;
  if (timestamp == null || expiry == null || timestamp > MAX_SAFE || expiry > MAX_SAFE) {
    throw new Error('this invoice has an unreadable expiry; refusing to pay it');
  }
  const expiresAt = timestamp + expiry;
  if (expiresAt > MAX_DATE_SECS) throw new Error('this invoice has an unreadable expiry; refusing to pay it');
  const now = BigInt(nowSec);
  if (now >= expiresAt) {
    throw new Error('this invoice expired at ' + expiryText(expiresAt) + '; refusing to pay it');
  }
  const cltvField = tagged.find((f) => f.type === 24);
  const cltv = cltvField ? readGroups(cltvField.data) : 18n;
  if (cltv == null || cltv > MAX_SAFE) throw new Error('this invoice has an unreadable final CLTV; refusing to pay it');
  const maxFeeMsat = routingFeeCapMsat(d.amountMsat);
  if (maxFeeMsat > MAX_SAFE) throw new Error('this invoice amount is too large to pay exactly; refusing to pay it');
  const payee = recoverPayee(parts, namedPayee);
  const descriptionHash = hashes.length ? groupsToHex(hashes[0].data, 32) : null;
  if (hashes.length && !descriptionHash) throw new Error('this invoice has a malformed description; refusing to pay it');
  return {
    kind: d.chain === 'btc' ? 'BTC' : d.asset,
    network: d.network,
    chain: d.chain,
    asset: d.asset,
    amountMsat: d.amountMsat,
    paymentHash: d.paymentHash,
    minFinalCltv: Number(cltv),
    timestamp: Number(timestamp),
    expiry: Number(expiry),
    expiresAt: Number(expiresAt),
    payee,
    description,
    descriptionHash,
    maxFeeMsat,
  };
}

// The rows the approval window shows. `precision` is the asset's atom precision
// (8 for BTC); the invoice amount is in thousandths of an atom.
export function invoiceApprovalRows(inv, { ticker, precision }) {
  let descRow;
  if (inv.description != null) descRow = ['Description', showDescription(inv.description)];
  else if (inv.descriptionHash) descRow = ['Description hash', inv.descriptionHash];
  else descRow = ['Description', '(none)'];
  return [
    ['Amount', formatMsat(inv.amountMsat, precision, ticker)],
    ['Payee', inv.payee],
    descRow,
    ['Expiry', expiryText(inv.expiresAt)],
    ['Routing fee at most', formatMsat(inv.maxFeeMsat, precision, ticker)],
  ];
}

// Null when `kind` is what the invoice is paid in, otherwise the error to show.
export function invoiceKindMismatch(inv, kind, tickerFor) {
  if (inv.kind === kind) return null;
  const want = inv.kind === 'BTC' ? 'BTC' : tickerFor(inv.kind);
  const have = kind === 'BTC' ? 'BTC' : tickerFor(kind);
  return 'this invoice is paid in ' + want + ', not ' + have + '; pay it from your ' + want + ' Lightning node';
}

// The arguments seqlnNodePay enforces: the payment hash, the amount, the final
// CLTV and the fee cap of the invoice that was shown. maxCltv is not set; that
// parameter bounds the whole route, and the invoice's final CLTV is not a route cap.
export function nodePayArgs(node_key, bolt11, inv) {
  return {
    node_key,
    bolt11,
    wantHash: inv.paymentHash,
    amountMsat: Number(inv.amountMsat),
    maxFeeMsat: Number(inv.maxFeeMsat),
    minFinalCltv: inv.minFinalCltv,
  };
}

function formatMsat(msat, precision, ticker) {
  const places = (Number(precision) || 0) + 3;
  return fmtAtoms(msat, places) + ' ' + ticker + ' (' + msat.toString() + ' msat)';
}

function showDescription(text) {
  const cleaned = String(text).replace(BIDI_AND_CONTROLS, '\uFFFD').trim();
  return cleaned || '(none)';
}

function expiryText(expiresAt) {
  const at = BigInt(expiresAt);
  if (at < 0n || at > MAX_DATE_SECS) return 'unix ' + at.toString();
  return new Date(Number(at) * 1000).toISOString();
}

function splitInvoice(bolt11) {
  let s = String(bolt11).trim().toLowerCase();
  if (s.startsWith('lightning:')) s = s.slice('lightning:'.length);
  const sep = s.lastIndexOf('1');
  if (sep < 1) throw new Error('not an invoice this wallet can pay: not a BOLT11 invoice');
  const hrp = s.slice(0, sep);
  const vals = [];
  for (const ch of s.slice(sep + 1)) {
    const v = CHARSET.indexOf(ch);
    if (v < 0) throw new Error('not an invoice this wallet can pay: not a BOLT11 invoice');
    vals.push(v);
  }
  if (vals.length < 7 + 104 + 6) throw new Error('not an invoice this wallet can pay: not a BOLT11 invoice');
  return { hrp, vals };
}

function taggedFields(vals) {
  const end = vals.length - 104 - 6;
  const out = [];
  let i = 7;
  while (i < end) {
    if (i + 3 > end) {
      throw new Error('not an invoice this wallet can pay: malformed tagged field');
    }
    const type = vals[i];
    const len = (vals[i + 1] << 5) | vals[i + 2];
    i += 3;
    if (i + len > end) {
      throw new Error('not an invoice this wallet can pay: malformed tagged field');
    }
    out.push({ type, data: vals.slice(i, i + len) });
    i += len;
  }
  return out;
}

function readBits(vals, at, count) {
  let n = 0n;
  for (let i = 0; i < count; i++) n = (n << 5n) + BigInt(vals[at + i]);
  return n;
}

function readGroups(groups) {
  let n = 0n;
  for (const g of groups) {
    if (g < 0 || g > 31) return null;
    n = (n << 5n) + BigInt(g);
  }
  return n;
}

// 5-bit groups to bytes. `nbytes` requires that many bytes and zero padding only.
function bytesFromGroups(groups, nbytes) {
  const out = convertBits(groups, 5, 8, false);
  if (!out || out.length !== nbytes) return null;
  return out;
}

function groupsToHex(groups, nbytes) {
  const b = bytesFromGroups(groups, nbytes);
  return b ? bytesToHex(b) : null;
}

function utf8FromGroups(groups) {
  const bytes = convertBits(groups, 5, 8, false);
  if (!bytes) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return null; }
}

function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0;
  const ret = [];
  const maxv = (1 << to) - 1;
  for (const value of data) {
    if (value < 0 || (value >> from) !== 0) return null;
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      ret.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits) ret.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || ((acc << (to - bits)) & maxv) !== 0) {
    return null;
  }
  return Uint8Array.from(ret);
}

// The signature is the last 104 groups (65 bytes: r || s || recovery id) over
// sha256(hrp || data-without-signature). A named payee must be the key it recovers;
// low-s is required only when an explicit payee tag is present (per BOLT11).
function recoverPayee(parts, namedPayee) {
  const data = parts.vals.slice(0, parts.vals.length - 6);
  const sigBytes = convertBits(data.slice(data.length - 104), 5, 8, false);
  const body = convertBits(data.slice(0, data.length - 104), 5, 8, true);
  if (!sigBytes || sigBytes.length !== 65 || !body) {
    throw new Error('this invoice has a malformed signature; refusing to pay it');
  }
  const recId = sigBytes[64];
  if (recId > 3) throw new Error('this invoice has a malformed signature; refusing to pay it');
  const hrpBytes = new TextEncoder().encode(parts.hrp);
  const msg = new Uint8Array(hrpBytes.length + body.length);
  msg.set(hrpBytes, 0);
  msg.set(body, hrpBytes.length);
  const hash = sha256(msg);
  const recovered = new Uint8Array(65);
  recovered[0] = recId;
  recovered.set(sigBytes.subarray(0, 64), 1);
  let sig;
  try { sig = secp256k1.Signature.fromBytes(recovered, 'recovered'); }
  catch { throw new Error('this invoice has a malformed signature; refusing to pay it'); }
  const requireLowS = Boolean(namedPayee);
  if (requireLowS && sig.hasHighS()) {
    throw new Error('this invoice signature is not low-s; refusing to pay it');
  }
  let pub;
  try { pub = bytesToHex(sig.recoverPublicKey(hash).toBytes(true)); }
  catch { throw new Error('this invoice does not name a payee; refusing to pay it'); }
  if (namedPayee && pub !== namedPayee) {
    throw new Error('this invoice signature does not match its payee; refusing to pay it');
  }
  if (!secp256k1.verify(sig.toBytes('compact'), hash, hexToBytes(pub), { prehash: false, lowS: requireLowS })) {
    throw new Error('this invoice signature does not match its payee; refusing to pay it');
  }
  return pub;
}
