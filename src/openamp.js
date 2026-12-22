// OpenAMP restricted-asset client (enclave-custodied ledger for permissioned
// assets). Ported from the web wallet with the same non-negotiable safety
// mechanism: the wallet NEVER blind-signs — every transfer sighash is
// recomputed locally (enclaveSighash) from explorer-resolved prevouts and the
// transfer is aborted on any mismatch. Signing is deterministic BIP340 at
// m/5/0 inside Rust (openampSignSighash); no key material touches JS.
//
// Restricted balances are equal-standing rows in the same UI as every other
// asset — no privileged label (first principle 3). Route values are prefixed
// "oamp:<assetId>" to distinguish enclave transfers from on-chain sends.

import { openampComputeAid, enclaveSighash, decodeEnclaveSpend, Address } from '../pkg/lwk_wasm.js';
import {
  isDampAsset, oampDeriveEnclave, oampBuildEnclaveScript, verifyEnclave, verifyEnclaveAddress, makeVerifiedAssetCache,
} from '../vendor/oamp-enclave.js';
import { sha256 } from './btcsign.js';
import { supervisionMessage, targetHash, PAUSE_TARGET } from './supervision.js';
import { assertReadableSpendOutputs, summarizeSpendEffects } from './openamp-spend.js';
import { OPENAMP, ESPLORA } from './config.js';
import * as A from './assets.js';
import { getSigner, getNetwork } from './engine.js';
import { stGet, stSet, hexToBytes, bytesToHex } from './util.js';

let OAMP_AID = '';
let OAMP_XONLY = '';
let oampAssets = {};        // assetId -> record
let oampBalances = {};      // assetId -> atoms (string)
let oampLegacyBalances = {};
let oampUser = null;
let OAMP_LEGACY_AID = '';
// Bumped whenever the identity above is dropped (lock, another wallet, removal). Every
// async step captures it first and abandons its result when it moved, so a slow request
// of the old wallet can never write its identity or balances back after the reset.
let epoch = 0;

A.registerOampAssets(() => oampAssets);

export function isOampAsset(v) { return typeof v === 'string' && v.startsWith('oamp:'); }
export function oampId(v) { return v.slice(5); }
export function aid() { return OAMP_AID; }
export function xonly() { return OAMP_XONLY; }
export function assets() { return oampAssets; }
export function balancesMap() { return oampBalances; }
export function legacyBalancesMap() { return oampLegacyBalances; }
export function userRecord() { return oampUser; }

// The explorer is the only trusted source of issuance facts (never the policy server).
async function esploraJson(path) {
  const r = await fetch(ESPLORA + path, { cache: 'no-store' });
  if (!r.ok) throw new Error('explorer lookup failed: HTTP ' + r.status);
  return r.json();
}
const newVerifiedCache = () => makeVerifiedAssetCache(
  (id) => oampFetch('/v1/assets/' + encodeURIComponent(id)), esploraJson);
let verifiedCache = newVerifiedCache();

// The asset's policy key, issuer key and clawback flag as its on-chain issuance commits to them:
// the contract is hashed, the hash is matched to the issuance input on the explorer, and the asset
// id is re-derived from it. Anything the policy server says that disagrees is refused. The result
// is the only source of those three fields; throws (fails closed) on a forged or unverifiable asset.
export function verifiedAssetFor(assetId) {
  const id = String(assetId || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(id)) return Promise.reject(new Error('asset must be a 32-byte asset id'));
  return verifiedCache(id, OPENAMP);
}

// Drop everything cached for the wallet that was open: its enclave identity, deposit and balance
// reads, verified-contract entries, and every review it had pending. Called the moment a wallet is
// locked, replaced or removed, before anything awaits, so the next wallet starts from nothing.
export function resetOpenamp() {
  epoch++;
  OAMP_AID = ''; OAMP_XONLY = ''; OAMP_LEGACY_AID = '';
  oampAssets = {}; oampBalances = {}; oampLegacyBalances = {}; oampUser = null;
  drafts.clear(); spends.clear(); supervisions.clear();
  verifiedCache = newVerifiedCache();
}
// The wallet's local transfer log is per wallet too: it goes with the wallet that made it.
export async function clearTransferHistory() { await stSet('local', 'ext.oampTransfers', []); }
const stale = (ep) => ep !== epoch;
const walletChanged = () => new Error('the wallet changed; try again');

async function oampFetch(path, opts) {
  const r = await fetch(OPENAMP + path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || j.message || ('OpenAMP HTTP ' + r.status));
  return j;
}

// Derive the m/5/0 identity, compute the AID LOCALLY, register (idempotent),
// assert the server agrees. Non-fatal: an unreachable enclave never blocks the
// rest of the wallet.
export async function oampInit() {
  const signer = getSigner();
  if (!signer) { resetOpenamp(); return false; }
  let ep = epoch;
  try {
    const key = signer.openampXonlyPubkey();
    // The identity kept is another wallet's: nothing of it survives into this one.
    if (OAMP_XONLY && OAMP_XONLY !== key) resetOpenamp();
    ep = epoch;
    OAMP_XONLY = key;
    if (OAMP_XONLY.length !== 64) throw new Error('bad m/5/0 enclave key');
    const localAid = openampComputeAid([OAMP_XONLY]);
    const j = await oampFetch('/v1/users', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkeys: [OAMP_XONLY] }),
    });
    if ((j.aid || '') !== localAid) throw new Error('AID mismatch (server vs local); refusing');
    if (stale(ep)) return false;
    OAMP_AID = localAid;
    try {
      const kp = signer.htlcKeypair();
      const legacyXonly = (kp.public_key || '').slice(2);
      OAMP_LEGACY_AID = legacyXonly.length === 64 ? openampComputeAid([legacyXonly]) : '';
    } catch { OAMP_LEGACY_AID = ''; }
    await loadAssets();
    await refreshUser();
    return !stale(ep) && !!OAMP_AID;
  } catch (e) {
    console.warn('[openamp] init skipped:', e?.message ?? e);
    // A failure of an init that belongs to a wallet since replaced must not touch the current one.
    if (!stale(ep)) OAMP_AID = '';
    return false;
  }
}

// The policy server's list is display data (ticker, name, precision, rules). What it says of an
// asset's keys and clawback is replaced with what the asset's issuance commits to; an asset whose
// issuance cannot be verified is not listed at all, so no balance, address or trade is offered for
// it. OpenDAMP assets are kept as display rows only: this enclave flow never signs for them.
export async function loadAssets() {
  const ep = epoch;
  try {
    const j = await oampFetch('/v1/assets');
    const next = {};
    await Promise.all((j.assets || []).map(async (a) => {
      if (!a || !/^[0-9a-f]{64}$/.test(String(a.id || ''))) return;
      const { policy_pub, policy_pubkey, issuer_pub, issuer_pubkey, clawback, ...display } = a;
      try {
        const v = await verifiedAssetFor(a.id);
        next[a.id] = { ...display, policy_pub: v.policy_pub, issuer_pub: v.issuer_pub, clawback: v.clawback };
      } catch (e) {
        if (isDampAsset(a)) next[a.id] = display;
        else console.warn('[openamp] asset ' + a.id + ' not listed:', e?.message ?? e);
      }
    }));
    if (!stale(ep)) oampAssets = next;
  } catch {}
}

export async function refreshUser() {
  if (!OAMP_AID) { oampUser = null; return; }
  const ep = epoch;
  try {
    const j = await oampFetch('/v1/users/' + encodeURIComponent(OAMP_AID));
    if (stale(ep)) return;
    oampUser = { categories: Array.isArray(j.categories) ? j.categories : [], frozen: !!j.frozen };
  } catch {}
}

export async function refreshBalances() {
  if (!OAMP_AID) { oampBalances = {}; oampLegacyBalances = {}; return; }
  const ep = epoch;
  const next = {};
  await Promise.all(Object.keys(oampAssets).map(async (id) => {
    try {
      const j = await oampFetch('/v1/users/' + encodeURIComponent(OAMP_AID) + '/balance?asset=' + encodeURIComponent(id));
      next[id] = String(BigInt(j.atoms || 0));
    } catch {}
  }));
  if (stale(ep)) return;
  oampBalances = next;
  const legacy = {};
  if (OAMP_LEGACY_AID && OAMP_LEGACY_AID !== OAMP_AID) {
    await Promise.all(Object.keys(oampAssets).map(async (id) => {
      try {
        const j = await oampFetch('/v1/users/' + encodeURIComponent(OAMP_LEGACY_AID) + '/balance?asset=' + encodeURIComponent(id));
        const a = BigInt(j.atoms || 0);
        if (a > 0n) legacy[id] = String(a);
      } catch {}
    }));
  }
  if (stale(ep)) return;
  oampLegacyBalances = legacy;
}

// The enclave address to pay in `assetId`, shown only once checked here: the script behind it is
// derived from this wallet's own key and the policy key, issuer key and clawback the asset's issuance
// commits to (never the server's say-so), and the address, plain or confidential, must decode to
// exactly that script. A forged or mismatched answer, or an asset that cannot be verified, throws.
export async function depositAddress(assetId) {
  if (!OAMP_AID || !OAMP_XONLY) throw new Error('OpenAMP identity is not registered');
  const ep = epoch;
  const id = String(assetId || '').toLowerCase();
  const asset = await verifiedAssetFor(id);
  const j = await oampFetch('/v1/users/' + encodeURIComponent(OAMP_AID) + '/address?asset=' + encodeURIComponent(id));
  const e = verifyEnclave(j, OAMP_XONLY, asset);
  verifyEnclaveAddress(j.address, e.script, scriptOf);
  if (stale(ep)) throw walletChanged();
  return j.address;
}

// Plain-language restriction legend for a restricted asset's row (disclosure,
// not privilege).
export function composeLegend(assetId) {
  const a = oampAssets[assetId] || {};
  const parts = ['Restricted asset: every transfer needs the policy server co-signature.'];
  const r = a.rules || {};
  if (a.clawback) parts.push('Issuer clawback is disclosed and in force.');
  if (Array.isArray(r.allowed_categories) && r.allowed_categories.length) parts.push('Only eligible, categorised holders may receive it.');
  if (r.lockin_until_height > 0) parts.push('Locked until Sequentia block ' + r.lockin_until_height + '.');
  return parts.join(' ');
}

// Resolve each input's prevout from the explorer (the taproot SIGHASH_DEFAULT
// commits to every prevout, so all are needed to recompute a sighash locally).
async function resolvePrevouts(inputs) {
  const prevouts = new Array(inputs.length);
  await Promise.all(inputs.map(async (inp) => {
    const r = await fetch(ESPLORA + '/tx/' + encodeURIComponent(inp.txid));
    if (!r.ok) throw new Error('explorer lookup failed for input ' + inp.index);
    const j = await r.json();
    const o = (j.vout || [])[inp.vout];
    if (!o) throw new Error('prevout ' + inp.txid + ':' + inp.vout + ' not found');
    if (o.value == null || !o.asset) throw new Error('input ' + inp.index + ' spends a confidential/unresolved prevout; cannot verify the sighash');
    prevouts[inp.index] = { asset: o.asset, value: BigInt(o.value), script: o.scriptpubkey };
  }));
  return prevouts;
}

// BIP341 NUMS internal key shared by every OpenAMP enclave taproot output (contract-v1 §4).
const OAMP_NUMS_XONLY = '50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0';

function oampParseAtoms(v) {
  if (typeof v === 'bigint') return v >= 0n ? v : null;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v);
  return null;
}

function oampExpectedConvertAtoms(assetId) {
  const a = oampAssets ? oampAssets[assetId] : null;
  const raw = a && a.rules ? a.rules.fee_convert_atoms : undefined;
  if (raw !== undefined && raw !== null && raw !== '') {
    const n = oampParseAtoms(raw);
    if (n !== null) return n;
  }
  return 1n;
}

function oampTaggedHash(tag, ...chunks) {
  const th = sha256(new TextEncoder().encode(tag));
  let len = th.length * 2;
  for (const c of chunks) len += c.length;
  const buf = new Uint8Array(len);
  buf.set(th, 0);
  buf.set(th, th.length);
  let off = th.length * 2;
  for (const c of chunks) { buf.set(c, off); off += c.length; }
  return sha256(buf);
}

// The enclave derivations are the web wallet's, vendored verbatim (vendor/oamp-enclave.js).
export const deriveEnclave = oampDeriveEnclave;
export const buildEnclaveScript = oampBuildEnclaveScript;

// Verify the decoded effects of a wallet-initiated OpenAMP transfer draft before offering
// confirmation or signing. Returns a reason string if invalid, or null if valid.
export function transferProblem(effects, { assetId, atoms, convertAtoms = 0n, maxConvertAtoms = 0n, self = false, recipientScript = '' }) {
  if (!effects || !Array.isArray(effects.outputs)) return 'transfer draft outputs could not be decoded';
  if (effects.any_confidential) return 'transfer draft contains confidential outputs the wallet cannot decode';
  const reqAtoms = oampParseAtoms(atoms);
  if (reqAtoms == null || reqAtoms <= 0n) return 'transfer draft has an invalid requested amount';
  const conv = convertAtoms == null ? 0n : oampParseAtoms(convertAtoms);
  if (conv == null) return 'transfer draft has an invalid converted fee';
  const maxConv = maxConvertAtoms == null ? 0n : oampParseAtoms(maxConvertAtoms);
  if (maxConv == null) return 'transfer draft has an invalid expected converted fee';
  if (conv > maxConv) return 'transfer draft converted fee exceeds the expected fee';
  const aid = String(assetId).toLowerCase();
  for (const o of effects.outputs) {
    if (o.asset == null || o.value == null) return 'transfer draft contains an unreadable output';
    if (oampParseAtoms(o.value) == null) return 'transfer draft contains an invalid output amount';
    if (o.is_fee && String(o.asset).toLowerCase() === aid) return 'transfer draft puts the restricted asset in a fee output';
  }
  const mineIn = (effects.inputs || []).filter((i) => i.mine);
  if (!mineIn.length) return 'transfer draft spends none of your enclave outputs';
  let myIn = 0n;
  for (const i of mineIn) {
    if (i.asset == null || i.value == null) return 'transfer draft spends an unreadable input';
    const iv = oampParseAtoms(i.value);
    if (iv == null) return 'transfer draft spends an input with an invalid amount';
    if (String(i.asset).toLowerCase() !== aid) return 'transfer draft spends an input of another asset';
    myIn += iv;
  }
  if (myIn <= 0n) return 'transfer draft spends zero of your enclave asset';
  const wantRecip = String(recipientScript || '').toLowerCase();
  if (!self && !/^[0-9a-f]{68}$/.test(wantRecip)) return 'recipient enclave script could not be verified';
  let myOut = 0n;
  let recipOut = 0n;
  let otherRestrictedOut = 0n;
  for (const o of effects.outputs) {
    if (o.is_fee) continue;
    if (String(o.asset).toLowerCase() !== aid) continue;
    const v = oampParseAtoms(o.value);
    const spk = String(o.script || '').toLowerCase();
    if (o.mine) myOut += v;
    else if (!self && spk === wantRecip) recipOut += v;
    else otherRestrictedOut += v;
  }
  const maxOut = (self ? 0n : reqAtoms) + conv;
  if (myIn - myOut > maxOut) return 'transfer draft spends more of your asset than the transfer and fee';
  if (self) {
    if (myOut < reqAtoms) return 'transfer draft does not return the requested amount to your enclave';
  } else {
    if (recipOut < reqAtoms) return 'transfer draft does not pay the requested amount to the verified recipient';
    if (recipOut > reqAtoms + conv) return 'transfer draft overpays the verified recipient beyond the transfer and fee';
  }
  if (otherRestrictedOut > conv) return 'transfer draft diverts restricted asset to an unverified script';
  return null;
}

// Two-phase transfer. prepare: draft at the enclave, verify sender/recipient
// enclave scripts locally, recompute + verify every sighash locally, decode the
// real effects for the review. complete: sign the LOCALLY RECOMPUTED digests
// and submit.
const drafts = new Map();
let draftSeq = 0;

export async function prepareTransfer(assetId, recipientAid, atomsStr) {
  if (!OAMP_AID) throw new Error('OpenAMP identity is not registered');
  if (!OAMP_XONLY || !/^[0-9a-f]{64}$/i.test(OAMP_XONLY)) throw new Error('local enclave pubkey is unavailable');
  const atoms = BigInt(atomsStr);
  if (atoms <= 0n) throw new Error('amount must be greater than zero');
  if (atoms > 0x7fffffffffffffffn) throw new Error('amount exceeds the protocol maximum');
  const ep = epoch;
  assetId = String(assetId || '').toLowerCase();
  // The asset as its issuance commits to it: every key and the clawback leaf below are checked
  // against this, never against what the policy server sends alongside the draft.
  const asset = await verifiedAssetFor(assetId);
  const meta = A.assetMeta('oamp:' + assetId);
  // atoms MUST be a bare JSON number (openampd uint64-decodes and rejects strings).
  const body = '{"asset":' + JSON.stringify(assetId) + ',"sender_aid":' + JSON.stringify(OAMP_AID) +
    ',"recipient_aid":' + JSON.stringify(recipientAid) + ',"atoms":' + atoms.toString() + ',"fee_mode":"convert"}';
  const draft = await oampFetch('/v1/transfers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  if (!draft || !draft.tx || !Array.isArray(draft.to_sign) || !draft.to_sign.length) throw new Error('malformed transfer draft');
  const probe = decodeEnclaveSpend(draft.tx, [], []);
  assertReadableSpendOutputs(probe);
  const addr = await oampFetch('/v1/users/' + encodeURIComponent(OAMP_AID) + '/address?asset=' + encodeURIComponent(assetId));
  const leaf = addr.transfer_leaf, control = addr.transfer_control;
  if (!leaf || !control) throw new Error('enclave address is missing the transfer leaf/control');
  const myEnclave = verifyEnclave(addr, OAMP_XONLY, asset);
  const prevouts = await resolvePrevouts(probe.inputs || []);
  const signIdx = new Set();
  for (const s of draft.to_sign) {
    const idx = Number(s.input);
    if (!Number.isInteger(idx) || idx < 0 || idx >= prevouts.length) {
      throw new Error('input ' + s.input + ' is not an input of this transaction');
    }
    if (signIdx.has(idx)) throw new Error('to_sign contains duplicate input ' + idx);
    signIdx.add(idx);
    if (String(prevouts[idx].script || '').toLowerCase() !== myEnclave.script) {
      throw new Error('input ' + idx + ' prevout script does not match your enclave script');
    }
  }
  // Derive and verify the recipient's enclave script against recipientAid and our authenticated asset tree.
  const recipAidNorm = String(recipientAid || '').trim().toLowerCase();
  const isSelf = recipAidNorm === String(OAMP_AID).toLowerCase();
  let recipientScript;
  if (isSelf) {
    recipientScript = myEnclave.script;
  } else {
    const rAddr = await oampFetch('/v1/users/' + encodeURIComponent(recipientAid) + '/address?asset=' + encodeURIComponent(assetId));
    const hasAddrPub = !!(rAddr && rAddr.user_pubkey != null && String(rAddr.user_pubkey).trim() !== '');
    const addrPub = hasAddrPub ? String(rAddr.user_pubkey).trim().toLowerCase() : '';
    const hasAddrScript = !!(rAddr && rAddr.script_pubkey != null && String(rAddr.script_pubkey).trim() !== '');
    const addrScript = hasAddrScript ? String(rAddr.script_pubkey).trim().toLowerCase() : '';
    let rPub = addrPub;
    let aidOk = /^[0-9a-f]{64}$/.test(rPub) && openampComputeAid([rPub]) === recipAidNorm;
    if (!aidOk) {
      const rUser = await oampFetch('/v1/users/' + encodeURIComponent(recipientAid));
      const pubs = Array.isArray(rUser && rUser.pubkeys) ? rUser.pubkeys.map((p) => String(p || '').toLowerCase()) : [];
      if (pubs.length && pubs.every((p) => /^[0-9a-f]{64}$/.test(p)) && openampComputeAid(pubs) === recipAidNorm) {
        if (hasAddrPub) {
          if (!pubs.includes(addrPub)) throw new Error('recipient user_pubkey is not a member of recipient AID');
          rPub = addrPub;
          aidOk = true;
        } else {
          if (pubs.length > 1 && !hasAddrScript) {
            throw new Error('multi-key recipient address is missing user_pubkey and script_pubkey');
          }
          rPub = pubs[0];
          aidOk = true;
        }
      }
    }
    if (!aidOk) throw new Error('recipient pubkey could not be verified against recipient AID');
    recipientScript = buildEnclaveScript(rPub, myEnclave.policyX, myEnclave.clawSibling);
    if (hasAddrScript && addrScript !== recipientScript) {
      throw new Error('recipient script_pubkey does not match locally derived enclave script');
    }
  }
  const genesis = getNetwork().genesisBlockHash();
  const localDigests = {};
  const signedIndices = [];
  for (const s of draft.to_sign) {
    const idx = Number(s.input);
    const local = enclaveSighash(draft.tx, idx, prevouts, leaf, control, genesis);
    if (String(local).toLowerCase() !== String(s.sighash || '').toLowerCase()) {
      throw new Error('sighash mismatch at input ' + idx + '; refusing to sign');
    }
    localDigests[idx] = local;
    signedIndices.push(idx);
  }
  const effects = decodeEnclaveSpend(draft.tx, prevouts, [myEnclave.script]);
  const spentSet = new Set(effects.my_inputs_spent || []);
  if (spentSet.size !== signIdx.size || [...signIdx].some((i) => !spentSet.has(i))) {
    throw new Error('signed inputs do not match your spent enclave inputs; refusing to sign');
  }
  const problem = transferProblem(effects, {
    assetId,
    atoms,
    convertAtoms: draft.convert_atoms ?? 0n,
    maxConvertAtoms: oampExpectedConvertAtoms(assetId),
    self: isSelf,
    recipientScript,
  });
  if (problem) throw new Error(problem + '; refusing to sign');
  const summary = summarizeSpendEffects(effects, {
    leaf: 'transfer',
    signedInputs: signedIndices,
    prevouts,
  });

  // Derive fees and net outflow strictly from the decoded transaction (never
  // trusting the server's claimed draft.fee_sats or draft.convert_atoms).
  const assetKey = assetId.toLowerCase();
  const assetDeltaEntry = summary.netDeltas.find((d) => d.asset.toLowerCase() === assetKey);
  const assetNetOutflow = assetDeltaEntry && BigInt(assetDeltaEntry.delta) < 0n ? -BigInt(assetDeltaEntry.delta) : 0n;
  const assetExplicitFee = summary.fees.reduce(
    (sum, f) => (f.asset.toLowerCase() === assetKey ? sum + BigInt(f.value) : sum),
    0n,
  );
  const decodedConvertAtoms = isSelf
    ? assetNetOutflow
    : (assetNetOutflow > atoms + assetExplicitFee ? assetNetOutflow - atoms - assetExplicitFee : 0n);
  const decodedNetworkFee = summary.fees.length === 1
    ? summary.fees[0].value
    : summary.fees.length > 1
      ? summary.fees.map((f) => f.value).join('+')
      : null;

  if (stale(ep)) throw walletChanged();
  const id = 'o' + (++draftSeq) + '.' + Date.now();
  drafts.set(id, { draft, localDigests, assetId, recipientAid, atoms: atoms.toString(), at: Date.now() });
  for (const [k, v] of drafts) if (Date.now() - v.at > 600000) drafts.delete(k);

  const review = {
    network: 'OpenAMP restricted asset (enclave ledger)',
    assetId,
    recipientAid,
    atoms: atoms.toString(),
    ticker: meta.ticker,
    precision: meta.precision,
    convertFee: decodedConvertAtoms > 0n ? decodedConvertAtoms.toString() : null,
    networkFee: decodedNetworkFee,
    fees: summary.fees,
    netDeltas: summary.netDeltas,
    spending: (effects.my_inputs_spent || []).length,
    outputs: (effects.outputs || []).map((o) => ({
      asset: o.asset, value: String(o.value), mine: !!o.mine, isFee: !!o.is_fee,
    })),
    anyConfidential: false,
  };
  return { id, review };
}

export async function completeTransfer(id) {
  const e = drafts.get(id);
  if (!e) throw new Error('this review expired; rebuild the transfer');
  drafts.delete(id);
  const ep = epoch;
  const signer = getSigner();
  const sigs = {};
  for (const s of e.draft.to_sign) sigs[String(s.input)] = signer.openampSignSighash(e.localDigests[s.input]);
  const done = await oampFetch('/v1/transfers/' + encodeURIComponent(e.draft.id) + '/complete', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sigs }),
  });
  const txid = done.txid || '';
  // The wallet was locked, replaced or removed while the server completed: its log is gone with it.
  if (stale(ep)) return { txid };
  // Local transfer history (openampd has no history endpoint).
  try {
    const meta = A.assetMeta('oamp:' + e.assetId);
    const hist = (await stGet('local', 'ext.oampTransfers')) || [];
    // Re-checked after the read, with nothing awaited between it and the write.
    if (stale(ep)) return { txid };
    hist.unshift({ asset: e.assetId, ticker: meta.ticker, precision: meta.precision, recipient_aid: e.recipientAid, atoms: e.atoms, txid, time: Date.now() });
    await stSet('local', 'ext.oampTransfers', hist.slice(0, 100));
  } catch {}
  refreshBalances().catch(() => {});
  return { txid };
}
export function dropTransfer(id) { drafts.delete(id); }

export async function transferHistory() {
  return (await stGet('local', 'ext.oampTransfers')) || [];
}

// ── site-built enclave spends ───────────────────────────────────────────────
//
// A site whose backend is the transfer agent (SeqPal builds and completes its
// own policy-co-signed transfers) needs this wallet's half of the 2-of-2, but
// must not be handed a digest signer: the enclave key is exactly the key a
// signing oracle over transfer sighashes would drain. So the site supplies the
// TRANSACTION openampd built, never a sighash, and every digest signed below is
// recomputed here from explorer-resolved prevouts and this wallet's own enclave
// leaf — the same non-negotiable mechanism prepareTransfer uses for the wallet's
// own sends. Any sighash the site did send along is compared and a mismatch
// aborts; the signature is over our recomputation regardless.
//
// The wallet signs and returns; it never submits. Completion stays with the
// site's backend, which is the party that knows what the transfer means.

// Identity for a site that asked who this wallet is on the enclave ledger.
// Registration is idempotent and is retried here because oampInit is non-fatal
// at startup: an enclave that was unreachable then must not leave a site with
// no identity now.
export async function ensureIdentity() {
  if (!OAMP_AID) await oampInit();
  if (!OAMP_AID) throw new Error('the OpenAMP policy server is unreachable; try again');
  return { aid: OAMP_AID, xonly: OAMP_XONLY };
}

// Does any output of this spend pay the stated recipient's enclave address?
// The transaction pays scripts, not account ids, so the recipient a site names
// is otherwise just a claim on a screen. This turns it into something the
// wallet checked. It never decides the outcome: an enclave that cannot be
// reached, or a policy server that derives the output script some other way,
// must not block a legitimate transfer, so the answer is shown to the user
// rather than enforced.
async function checkRecipient(asset, assetId, recipientAid, outputs) {
  if (!recipientAid) return null;
  try {
    const a = await oampFetch('/v1/users/' + encodeURIComponent(recipientAid) +
      '/address?asset=' + encodeURIComponent(assetId));
    // The script the outputs are compared with is derived here from the recipient's own key.
    const want = verifyEnclave(a, await holderKey(recipientAid, a), asset).script;
    for (const o of outputs || []) {
      if (o.is_fee) continue;
      if (String(o.script || '').toLowerCase() === want) return true;
    }
    return false;
  } catch {
    return null;
  }
}

// The key an account id's enclave address is built on: the address's user_pubkey, accepted only
// when the account id commits to it (alone, or as one of the keys the user record lists).
async function holderKey(aid, addr) {
  const want = String(aid || '').trim().toLowerCase();
  const pub = String((addr && addr.user_pubkey) || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pub)) throw new Error('enclave address names no verifiable holder key');
  if (openampComputeAid([pub]) === want) return pub;
  const u = await oampFetch('/v1/users/' + encodeURIComponent(aid));
  const pubs = Array.isArray(u && u.pubkeys) ? u.pubkeys.map((p) => String(p || '').toLowerCase()) : [];
  if (pubs.includes(pub) && pubs.every((p) => /^[0-9a-f]{64}$/.test(p)) && openampComputeAid(pubs) === want) return pub;
  throw new Error('holder key could not be verified against the account id');
}

const spends = new Map();
let spendSeq = 0;

export async function prepareSpend({ asset, tx, toSign, recipientAid, leaf, fromAid }) {
  if (!OAMP_AID) throw new Error('OpenAMP identity is not registered');
  const assetId = String(asset || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/i.test(assetId)) throw new Error('asset must be a 32-byte asset id');
  const txHex = String(tx || '');
  if (!/^[0-9a-f]+$/i.test(txHex) || txHex.length < 40) throw new Error('a transaction is required');
  const list = Array.isArray(toSign) ? toSign : [];
  if (!list.length) throw new Error('there is nothing to sign');
  // Which leaf of the enclave's taproot tree this spend takes. 'transfer' is
  // the holder moving their own balance; 'claw' is an issuer sweeping a
  // holder's output under a disclosed clawback, which is a spend of THAT
  // holder's enclave address, so the leaf and control block come from theirs.
  const path = leaf === 'claw' ? 'claw' : 'transfer';
  const spendAid = path === 'claw' ? String(fromAid || '') : OAMP_AID;
  if (path === 'claw' && !/^[0-9a-f]{40}$/i.test(spendAid)) {
    throw new Error('a clawback needs the account id whose output is being swept');
  }

  // Never sign for a key we do not hold: the same guard the policy server
  // applies, applied before anything is fetched or computed.
  for (const s of list) {
    if (s.pubkey && String(s.pubkey).toLowerCase() !== String(OAMP_XONLY).toLowerCase()) {
      throw new Error('this transfer asks for a signature from a key this wallet does not hold');
    }
  }

  const probe = decodeEnclaveSpend(txHex, [], []);
  assertReadableSpendOutputs(probe);
  const ep = epoch;
  // Every key, script and leaf below is derived from the asset's issuance-committed contract and
  // the holder's own key; the policy server's answers are only compared with those.
  const verified = await verifiedAssetFor(assetId);
  const addrFor = (a) => oampFetch('/v1/users/' + encodeURIComponent(a) +
    '/address?asset=' + encodeURIComponent(assetId));
  const ownAddr = await addrFor(OAMP_AID);
  if (!ownAddr.transfer_leaf || !ownAddr.transfer_control) {
    throw new Error('enclave address is missing the transfer leaf/control');
  }
  // "Mine" in the decoded effects always means THIS wallet's outputs, whoever
  // the spend is from: on a clawback the sweep pays the issuer, and that is the
  // receipt worth showing. The script is derived here from the returned leaf and
  // control block. The policy server's script_pubkey is only accepted when
  // verifyEnclave finds it equal to that derivation, and it is never itself the
  // script the review classifies change with.
  const ownDerived = deriveEnclave(ownAddr.transfer_leaf, ownAddr.transfer_control, OAMP_XONLY);
  const mine = verifyEnclave(ownAddr, OAMP_XONLY, verified);
  if (ownDerived.script !== mine.script) {
    throw new Error('enclave script does not match the locally derived enclave script; refusing to sign');
  }
  const myScript = ownDerived.script;
  let spendAddr = ownAddr;
  let spend = mine;
  let leafScript = ownAddr.transfer_leaf;
  let control = ownAddr.transfer_control;
  if (path === 'claw') {
    if (!verified.clawback) throw new Error('this asset discloses no clawback, so there is no clawback leaf to sign under');
    if (verified.issuer_pub !== String(OAMP_XONLY).toLowerCase()) {
      throw new Error('only the asset issuer can sweep under its clawback');
    }
    spendAddr = await addrFor(spendAid);
    spend = verifyEnclave(spendAddr, await holderKey(spendAid, spendAddr), verified);
    // The claw leaf is the issuer's CheckSigPair with the policy key; its control block is the
    // holder's transfer leaf as the sibling, under the same output key. The string check comes
    // first, then the same derivation must reproduce the holder's enclave script.
    const expectLeaf = '20' + verified.issuer_pub + 'ad20' + verified.policy_pub + 'ac';
    const tl = hexToBytes(String(spendAddr.transfer_leaf));
    const expectControl = String(spendAddr.transfer_control).slice(0, 2).toLowerCase() + OAMP_NUMS_XONLY +
      bytesToHex(oampTaggedHash('TapLeaf/elements', Uint8Array.of(0xc4, tl.length), tl));
    if (String(spendAddr.claw_leaf || '').toLowerCase() !== expectLeaf ||
        String(spendAddr.claw_control || '').toLowerCase() !== expectControl) {
      throw new Error('the clawback leaf does not match the asset\'s committed contract; refusing to sign');
    }
    const clawDerived = deriveEnclave(spendAddr.claw_leaf, spendAddr.claw_control, verified.issuer_pub);
    if (clawDerived.script !== spend.script) {
      throw new Error('the clawback leaf does not derive the holder\'s enclave script; refusing to sign');
    }
    leafScript = spendAddr.claw_leaf;
    control = spendAddr.claw_control;
  } else if (spend.script !== myScript) {
    throw new Error('enclave script does not match the locally derived enclave script; refusing to sign');
  }
  if (!leafScript || !control) {
    throw new Error('enclave address is missing the transfer leaf/control');
  }
  const prevouts = await resolvePrevouts(probe.inputs || []);
  const genesis = getNetwork().genesisBlockHash();

  const localDigests = {};
  for (const s of list) {
    const idx = Number(s.input);
    if (!Number.isInteger(idx) || idx < 0 || idx >= (probe.inputs || []).length) {
      throw new Error('input ' + s.input + ' is not an input of this transaction');
    }
    const prevScript = String(prevouts[idx].script || '').toLowerCase();
    if (prevScript !== spend.script) {
      throw new Error('input ' + idx + ' prevout script does not match the verified enclave script; refusing to sign');
    }
    // A transfer spends this wallet's own enclave. The prevout and the script the
    // review treats as change are the same derived script.
    if (path !== 'claw' && prevScript !== myScript) {
      throw new Error('input ' + idx + ' prevout script does not match the locally derived enclave script; refusing to sign');
    }
    const local = enclaveSighash(txHex, idx, prevouts, leafScript, control, genesis);
    if (s.sighash && String(local).toLowerCase() !== String(s.sighash).toLowerCase()) {
      throw new Error('sighash mismatch at input ' + idx + '; refusing to sign');
    }
    localDigests[idx] = local;
  }

  const effects = decodeEnclaveSpend(txHex, prevouts, [myScript]);
  for (const o of effects.outputs || []) {
    if (o.is_fee) continue;
    const isMine = String(o.script || '').toLowerCase() === myScript;
    if (!!o.mine !== isMine) {
      throw new Error('an output was classified against a script other than the derived enclave script; refusing to sign');
    }
  }
  const signedIndices = list.map((s) => Number(s.input));
  const summary = summarizeSpendEffects(effects, {
    leaf: path,
    signedInputs: signedIndices,
    fromScript: spend.script,
    prevouts,
  });
  const outs = (effects.outputs || []).filter((o) => !o.is_fee);
  const meta = A.assetMeta('oamp:' + assetId);
  const paysRecipient = await checkRecipient(verified, assetId, recipientAid, effects.outputs || []);
  if (stale(ep)) throw walletChanged();

  const id = 's' + (++spendSeq) + '.' + Date.now();
  spends.set(id, { localDigests, at: Date.now() });
  for (const [k, v] of spends) if (Date.now() - v.at > 600000) spends.delete(k);

  const review = {
    leaf: path,
    fromAid: spendAid,
    ticker: meta.ticker,
    precision: meta.precision,
    inputs: list.length,
    recipientAid: recipientAid || null,
    paysRecipient,
    netDeltas: summary.netDeltas,
    fees: summary.fees,
    seized: summary.seized,
    received: summary.received,
    leaving: summary.leaving,
    change: outs.filter((o) => o.mine).length,
    anyConfidential: false,
  };
  return { id, review };
}

// Sign the LOCALLY RECOMPUTED digests and hand the signatures back. The map is
// keyed by input index, which is the shape openampd's completion endpoint takes.
export function completeSpend(id) {
  const e = spends.get(id);
  if (!e) throw new Error('this review expired; rebuild the transfer');
  spends.delete(id);
  const signer = getSigner();
  const sigs = {};
  for (const [idx, digest] of Object.entries(e.localDigests)) {
    sigs[String(idx)] = signer.openampSignSighash(digest);
  }
  return { sigs };
}

// Sign a domain-tagged statement with the enclave key. The tag and message have
// already been through checkSigningRequest, which is what keeps this from being
// a digest signer: the key never signs bytes the caller chose outright, only
// sha256(sha256(tag)||sha256(tag)||message) for a tag that is not a consensus
// tag. Returns a 128-hex BIP340 signature.
export function signTagged(tag, messageHex) {
  const signer = getSigner();
  if (!signer) throw new Error('the wallet is locked');
  // Derived, not fetched: signing a statement is a local operation and must not
  // fail because the policy server happens to be unreachable.
  return { signature: signer.openampSignTagged(tag, messageHex), xonly: OAMP_XONLY || signer.openampXonlyPubkey() };
}

// ── supervised-asset freezes ────────────────────────────────────────────────
//
// A freely-tradable (supervised) asset is governed by an OPERATIONAL key that
// its asset id commits to, and for an asset issued through a platform like
// SeqPal that key is this wallet's own enclave key. Freezing a holder means
// signing a message the node computes over the freeze, which a site could only
// hand over as 32 opaque bytes -- and a digest chosen by someone else is exactly
// what this key must never sign.
//
// So the wallet rebuilds it. src/supervision.js reproduces the node's layout,
// which is a BIP340 tagged hash over a short list of readable fields, and what
// is signed below is the wallet's own reconstruction from the asset, the address
// and the outpoint shown in the approval window. A site that misdescribes any of
// them gets a signature the network rejects, not a freeze nobody intended.

const sha256d = (b) => sha256(sha256(b));

// Resolve the script a freeze names. An address is what an issuer types and what
// the approval window can show, so it is the input; the script is derived here.
function scriptOf(address) {
  const a = new Address(String(address));
  const spk = a.scriptPubkey().toString();
  if (!/^[0-9a-f]+$/i.test(spk)) throw new Error('could not read that address');
  return spk;
}

const supervisions = new Map();
let supSeq = 0;

export function prepareSupervision({ kind, asset, address, txid, vout }) {
  if (!OAMP_XONLY) throw new Error('the wallet is locked');
  const assetId = String(asset || '');
  if (!/^[0-9a-f]{64}$/i.test(assetId)) throw new Error('asset must be a 32-byte asset id');
  const action = String(kind || '');
  if (!['freeze', 'unfreeze', 'pause'].includes(action)) {
    throw new Error('kind must be freeze, unfreeze or pause');
  }

  let target = PAUSE_TARGET;
  let script = null;
  if (action !== 'pause') {
    if (!address) throw new Error('an address is required');
    script = scriptOf(address);
    target = targetHash(sha256d, script);
  }
  const { tag, messageHex } = supervisionMessage({ kind: action, asset: assetId, target, txid, vout });

  const id = 'v' + (++supSeq) + '.' + Date.now();
  supervisions.set(id, { tag, messageHex, at: Date.now() });
  for (const [k, v] of supervisions) if (Date.now() - v.at > 600000) supervisions.delete(k);

  const meta = A.assetMeta(assetId);
  return {
    id,
    review: {
      kind: action,
      ticker: meta.ticker,
      asset: assetId,
      address: action === 'pause' ? null : String(address),
      script,
      outpoint: String(txid) + ':' + String(vout),
    },
  };
}

export function completeSupervision(id) {
  const e = supervisions.get(id);
  if (!e) throw new Error('this review expired; rebuild the freeze');
  supervisions.delete(id);
  const signer = getSigner();
  if (!signer) throw new Error('the wallet is locked');
  return { signature: signer.openampSignTagged(e.tag, e.messageHex), xonly: OAMP_XONLY };
}
