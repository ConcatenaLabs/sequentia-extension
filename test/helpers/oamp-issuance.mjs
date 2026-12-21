// Builds an OpenAMP asset as the chain commits to it: the contract, its hash, the issuance
// transaction an explorer would serve, and the policy server's record of it. The derivation is
// the issuance one (fast-merkle entropy, then asset id), written against the vendored primitives.
import { sha256 } from '../../vendor/btc.js';
import { issuanceMidstate } from '../../vendor/oamp-enclave.js';

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h) => Uint8Array.from(h.match(/../g) || [], (x) => parseInt(x, 16));
const rev = (b) => Uint8Array.from(b).reverse();
export const tagged = (tag, ...chunks) => {
  const th = sha256(new TextEncoder().encode(tag));
  return sha256(Uint8Array.from([...th, ...th, ...chunks.flatMap((c) => [...c])]));
};
// The tapleaf hash of the issuer's clawback leaf: the sibling every enclave of a clawback asset carries.
export const clawSiblingOf = (issuerX, policyX) =>
  hex(tagged('TapLeaf/elements', Uint8Array.of(0xc4, 68), unhex('20' + issuerX + 'ad20' + policyX + 'ac')));

export function makeIssuance({ policyX, issuerX, clawback = true, name = 'Test Bond', extra = {}, spendTxid = '11'.repeat(32), vout = 3 }) {
  const contract = { issuer_pubkey: issuerX, name, openamp: { clawback, policy_pubkey: policyX, type: 'restricted', version: 1, ...extra }, version: 0 };
  // Keys sorted, the way the contract is committed.
  const sorted = (v) => Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
  const bytes = JSON.stringify(sorted(contract));
  const digest = sha256(new TextEncoder().encode(bytes));
  const contractHash = hex(rev(digest));
  const prevout = new Uint8Array(36);
  prevout.set(rev(unhex(spendTxid)));
  new DataView(prevout.buffer).setUint32(32, vout, true);
  const entropy = issuanceMidstate(sha256(sha256(prevout)), digest);
  const assetId = hex(rev(issuanceMidstate(entropy, new Uint8Array(32))));
  const issueTxid = hex(sha256(new TextEncoder().encode('issue:' + assetId)));
  return {
    assetId, contract, contractHash, issueTxid,
    // What the policy server returns for /v1/assets/<id> (honest).
    asset: { id: assetId, contract, contract_hash: contractHash, issue_txid: issueTxid, policy_pub: policyX, issuer_pub: issuerX, clawback },
    // What the explorer returns for /tx/<issue_txid>.
    tx: { txid: issueTxid, vin: [{ txid: spendTxid, vout, issuance: { asset_id: assetId, is_reissuance: false, contract_hash: contractHash, asset_entropy: hex(rev(entropy)) } }] },
  };
}

// ── address encoders (the wallet decodes these; the tests need to make them) ──
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const expandHrp = (h) => [...h].map((c) => c.charCodeAt(0) >> 5).concat([0], [...h].map((c) => c.charCodeAt(0) & 31));
const to5 = (bytes) => { let acc = 0, bits = 0; const out = []; for (const b of bytes) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; out.push((acc >> bits) & 31); } acc &= (1 << bits) - 1; } if (bits) out.push((acc << (5 - bits)) & 31); return out; };
// An unconfidential segwit-v1 address: bech32m over the 32-byte program.
export function bech32mAddress(hrp, programHex) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  const data = [1, ...to5(unhex(programHex))];
  let chk = 1;
  for (const v of [...expandHrp(hrp), ...data, 0, 0, 0, 0, 0, 0]) { const b = chk >>> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= GEN[i]; }
  chk ^= 0x2bc830a3;
  return hrp + '1' + [...data, ...Array.from({ length: 6 }, (_, i) => (chk >>> (5 * (5 - i))) & 31)].map((v) => CHARSET[v]).join('');
}
// A confidential segwit-v1 address: blech32m over (blinding pubkey || 32-byte program).
export function blech32mAddress(hrp, blindingKeyHex, programHex) {
  const GEN = [0x7d52fba40bd886n, 0x5e8dbf1a03950cn, 0x1c3a3c74072a18n, 0x385d72fa0e5139n, 0x7093e5a608865bn];
  const data = [1, ...to5(unhex(blindingKeyHex + programHex))];
  let chk = 1n;
  for (const v of [...expandHrp(hrp), ...data, ...Array(12).fill(0)]) { const b = chk >> 55n; chk = ((chk & 0x7fffffffffffffn) << 5n) ^ BigInt(v); for (let i = 0; i < 5; i++) if ((b >> BigInt(i)) & 1n) chk ^= GEN[i]; }
  chk ^= 0x455972a3350f7a1n;
  return hrp + '1' + [...data, ...Array.from({ length: 12 }, (_, i) => Number((chk >> BigInt(5 * (11 - i))) & 31n))].map((v) => CHARSET[v]).join('');
}
