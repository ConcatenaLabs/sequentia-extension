// BTC on the Bitcoin ark, in the offscreen document.
//
// Bark's wallet on Bitcoin, compiled to wasm (btc-ark/pkg, the web wallet's build of the
// operator repository's `bark-wasm/`), runs in its own dedicated worker (btc-ark/worker.js,
// copied from the web wallet). It keeps its store in IndexedDB, reaches the ark server over
// gRPC-web and reads testnet4 from Esplora; its daemon claims Lightning payments the server
// holds for the wallet and takes in what is sent to it in the ark. This module owns that
// worker for as long as the offscreen document lives (vendor/btc-ark.js `mountBtcArk`, the
// web wallet's module), so the service worker never waits on it.
//
// The wallet opens in both modes once the extension is unlocked, so BTC held there is always
// in BTC's one figure. In default mode it also boards the wallet's confirmed BTC at its tb1
// addresses by itself (one transaction from those addresses to the ark, signed here with the
// phrase's own keys after the ark server has cosigned the board), when the service worker asks
// (`board`, once the kit wallet sees BTC on the chain and no BTC payment of its own is fresh).
//
// Messages (scope 'ark'), answered { ok, value } or { ok: false, error: { message } }:
//   'start' { mnemonic }              -> opens the wallet of that phrase (or leaves it open)
//   'stop'                            -> closes it and forgets the phrase
//   'status'                          -> { open, figures, lastBoard, lastError }
//   'info'                            -> the server's limits, the wallet's `info` (max_vtxo_sat,
//                                        min_board_sat, required_board_confirmations…), or null
//   'run'   { command, args }         -> the wallet's answer (e.g. 'address')
//   'quote' { to, sats } / 'send' { to, sats } -> vendor/btc-ark.js quote/send, amounts as strings
//   'max'   { to }                    -> the most the ark can pay `to` now, its fee taken off (sats), or null
//   'payOutcome' { hash, untilMs? }        -> a held payment followed to 'complete', 'came-back' or 'pending'
//   'invoice' { sats, description }   -> { invoice, payment_hash, expires_at }
//   'received' { hash }               -> the receive's state, claimed when paid
//   'ln'    { method, args }          -> the trade composer's BTC (`lightning()`), BigInt as { $big }
//   'board' { lim, changeNext, cap }  -> boards the confirmed BTC at the first `lim` keys
//   'name'  { op: 'state' | 'register' | 'words' | 'release' | 'ensure', name?, want? } -> { name, address,
//           display, isWordName, mark, verified, unreachable, refused, removed } of the payment name ('words'
//           takes the wallet's word name; 'ensure' starts the default name, with nothing asked)
// The balance is sent to the service worker as `arkBalance` after every change.
//
// The payment name (vendor/lnaddr.js, the web wallet's module): `name@LNADDR_DOMAIN`, held by a key of
// the phrase. While the ark is open this document keeps the link with the service that answers a
// payer: a Lightning wallet's invoice comes from this ark, for the amount it chose; a Sequentia
// wallet is given one of the signed receive codes this link leaves with the service and tops up
// while the ark is open (vendor/name-stock.js), each made by the service worker at an address the
// stock picks (`default.nameCode`), from the indices the service worker last gave
// (`default.nameIndices`, read every ten seconds: a reading a little old only picks inside an
// older window, which a restore still reads).

import { mountBtcArk, arkConfig } from './vendor/btc-ark.js';
import { decodeBolt11 } from './vendor/bolt11.js';
import { HDKey, mnemonicToSeedSync, btc } from './vendor/btc.js';
import { BTC_ARK, T4_API, BTC_FEERATE } from './src/config.js';
import { toWire, fromWire } from './src/wire.js';
import { WALLET_STOPPED, WALLET_STOPPED_CODE } from './src/wallet-stopped.js';
import { mountLnAddress, nameKey, metadataHash, namePinMark } from './vendor/lnaddr.js';
import { LSP, LNADDR_DOMAIN } from './src/config.js';

const BTC_DUST = 294n;
let arkGeneration = 0;
const A = { ark: null, fp: null, phrase: null, lastBoard: null, lastError: null, name: null, nameKey: null, idx: null, idxTimer: null, nameWant: false };
const sw = async (method, params = {}) => {
  const r = await chrome.runtime.sendMessage({ scope: 'ui', method, params });
  if (!r || !r.ok) throw new Error((r && r.error) || method + ' failed');
  return r.result;
};
async function readIndices() { try { A.idx = await sw('default.nameIndices'); } catch { /* the last reading stands */ } }
// What a payer may send to the name: from NAME_MIN_SAT up to the ark's largest coin, never above
// NAME_MAX_SAT (the web wallet's limits).
const NAME_MIN_SAT = 1000n, NAME_MAX_SAT = 1_000_000n;

async function fingerprint(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('ark-host/' + String(text).trim()));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function emit(event, data) {
  chrome.runtime.sendMessage({ scope: 'ark-event', event, data }).catch(() => {});
}
// The figures, and what default mode says about BTC leaving the ark alone (vendor/btc-ark.js exitNoteOf).
const figuresWire = (f) => ({ tag: A.tag, total: String(f.total), spendable: String(f.spendable), arriving: String(f.arriving), claimable: String(f.claimable || 0),
  exitNote: (A.ark && A.ark.exitNote && A.ark.exitNote()) || null });
const fmtBtc8 = (sats) => { const n = BigInt(sats), w = n / 100000000n, f = (n % 100000000n).toString().padStart(8, '0').replace(/0+$/, ''); return w.toString() + (f ? '.' + f : ''); };

async function start({ mnemonic, tag }) {
  const epoch = ++arkGeneration;
  if (!mnemonic) throw { message: 'the wallet is locked' };
  const config = arkConfig(BTC_ARK);
  if (!config) throw { message: 'no Bitcoin ark is configured' };
  const fp = await fingerprint(mnemonic);
  if (epoch !== arkGeneration) throw { code: WALLET_STOPPED_CODE, message: WALLET_STOPPED };
  if (A.ark && A.fp === fp) { A.tag = tag; await A.ark.open(); return { open: A.ark.isOpen() }; }
  stop();
  A.tag = tag;
  A.fp = fp; A.phrase = mnemonic.trim().replace(/\s+/g, ' ');
  A.ark = mountBtcArk({
    makeWorker: () => new Worker(new URL('./btc-ark/worker.js', import.meta.url), { type: 'module' }),
    mnemonic: () => A.phrase, config,
    decode: (s) => decodeBolt11(s),
    onChange: (f) => { if (A.fp === fp && A.ark?.isOpen()) emit('arkBalance', { ...figuresWire(f), tag: A.tag }); },
    log: (...a) => console.info(...a),
    fmt: fmtBtc8,
    store: { get: (k) => localStorage.getItem(k + '.' + fp), set: (k, v) => v == null ? localStorage.removeItem(k + '.' + fp) : localStorage.setItem(k + '.' + fp, v) },
  });
  await A.ark.open();
  emit('arkBalance', figuresWire(A.ark.figures()));
  startName(fp);
  return { open: true };
}

function startName(fp) {
  if (A.name) return;
  A.name = mountLnAddress({
    base: LSP.url, domain: LNADDR_DOMAIN,
    key: () => { if (!A.phrase) return null; if (!A.nameKey) A.nameKey = nameKey(A.phrase); return A.nameKey; },
    // The invoice commits to the LNURL-pay metadata the payer was served (LUD-06: its `h` is the
    // sha256 of exactly that string), so a payer that checks it pays the name.
    invoice: async (msat, metadata) => {
      const inv = await A.ark.invoiceCommitted(String(BigInt(msat) / 1000n), metadataHash(metadata));
      followNameInvoice(inv);
      return inv.invoice;
    },
    code: async () => { throw new Error('the stock makes codes'); },
    // No code until the indices are known: the stock never guesses where the window is.
    stockCode: async (index) => { if (!A.idx) return null; const c = await sw('default.nameCode', { index }); return typeof c === 'string' && c ? c : null; },
    nextUnused: () => (A.idx && Number.isInteger(A.idx.nextUnused) ? A.idx.nextUnused : 0),
    shownIndex: () => (A.idx && Number.isInteger(A.idx.shown) ? A.idx.shown : null),
    limits: () => {
      if (!A.ark || !A.ark.isOpen()) return null;
      let max = NAME_MAX_SAT;
      const i = A.ark.info(); if (i && i.max_vtxo_sat != null && BigInt(i.max_vtxo_sat) < max) max = BigInt(i.max_vtxo_sat);
      return max >= NAME_MIN_SAT ? { min_sat: NAME_MIN_SAT, max_sat: max } : null;
    },
    store: { get: (k) => localStorage.getItem('lnaddr.' + k + '.' + fp), set: (k, v) => v == null ? localStorage.removeItem('lnaddr.' + k + '.' + fp) : localStorage.setItem('lnaddr.' + k + '.' + fp, v) },
    onChange: () => emit('nameChanged', { name: A.name && A.name.name() }),
    log: (...a) => console.info(...a),
  });
  clearInterval(A.idxTimer);
  A.idxTimer = setInterval(readIndices, 10_000);
  readIndices().then(() => A.name && A.name.recover()).then(() => { if (A.name) A.name.start(); });
}
// The payment name and its stock as they stand, for a capture of a wallet that is held up
// (`nameStockDiag()` in this document's console, and the leaf host's `diag`): the name, whether the
// service said this key holds it and answers, whether the link waits for payers, how many codes the
// stock holds and when the first lapses, how many indices were handed out, and the indices the
// service worker last gave.
globalThis.nameStockDiag = () => {
  const n = A.name;
  if (!n) return { mounted: false };
  let st = null; try { st = n.stock(); } catch {}
  const untils = st ? Object.values(st.mine || {}).map((c) => Number(c && c.until)).filter((u) => Number.isFinite(u)) : [];
  return {
    mounted: true, name: n.name(), verified: n.verified(), unreachable: n.unreachable(), refused: n.refused(), waitingForPayers: n.running(),
    stock: st ? { codes: Object.keys(st.mine || {}).length, firstLapseInS: untils.length ? Math.min(...untils) - Math.floor(Date.now() / 1000) : null,
      handed: (st.handed || []).length } : null,
    indices: A.idx,
  };
};
// A payment to the name is claimed as soon as the server holds it, as Receive's own invoice is.
function followNameInvoice(inv) {
  (async () => {
    while (A.ark && Date.now() / 1000 < Number(inv.expires_at)) {
      await new Promise((ok) => setTimeout(ok, 3000));
      let r = null; try { r = await A.ark.received(inv.payment_hash); } catch {}
      if (r && r.state === 'paid') { emit('arkBalance', figuresWire(A.ark.figures())); return; }
    }
  })();
}
async function name({ op, name: wanted, want }) {
  if (!A.name) throw { message: 'the Bitcoin ark wallet is not open' };
  if (op === 'register') await A.name.register(String(wanted || ''));
  else if (op === 'words') await A.name.claimWordName();
  else if (op === 'release') await A.name.release();
  // Every wallet in default mode holds a name with nothing asked (vendor/lnaddr.js `ensure`): the
  // name its key holds at the service, else its word name; never again by itself once the person
  // removed it. It asks again by itself while the service does not answer, so this starts it and
  // answers at once; `want` is read each time it asks, so developer mode stops it.
  else if (op === 'ensure') {
    A.nameWant = !!want;
    if (A.nameWant) A.name.ensure({ want: () => A.nameWant }).then(() => { if (A.name) A.name.start(); }).catch(() => {});
  } else if (op !== 'state') throw { message: 'no name operation ' + op };
  // `display`: a word name with a capital for each word (vendor/word-name.js), for the person to
  // read; `address` stays in lower case, as the QR code, Copy and every lookup use it. `mark` is
  // the first four bytes of this wallet's name key, which someone paying the name for the first
  // time can check. `verified`: the service has said, since this document opened, that this key
  // holds the name; `unreachable`: it did not answer the last time it was asked; `refused`: why a
  // new name waits ('busy'). A name is shown, and put in the QR code, only while it is verified
  // and reachable.
  return { name: A.name.name(), address: A.name.address(), display: A.name.display(), isWordName: A.name.isWordName(),
    mark: ownNameMark(),
    verified: A.name.verified(), unreachable: A.name.unreachable(), refused: A.name.refused(), removed: A.name.removed() };
}
// This wallet's own mark: the first four bytes of its name key. Empty when the phrase is not open.
function ownNameMark() {
  try {
    if (!A.phrase) return '';
    if (!A.nameKey) A.nameKey = nameKey(A.phrase);
    return namePinMark(A.nameKey.pub);
  } catch { return ''; }
}

function stop() {
  arkGeneration++;
  if (A.ark) { try { A.ark.close(); } catch {} }
  if (A.name) { try { A.name.stop(); } catch {} }
  clearInterval(A.idxTimer); A.idxTimer = null; A.idx = null;
  A.ark = null; A.fp = null; A.phrase = null; A.name = null; A.nameKey = null; A.nameWant = false;
}

// ---- the board's funding, built and signed here with the phrase's own keys ----
function keys() {
  const root = HDKey.fromMasterSeed(mnemonicToSeedSync(A.phrase));
  return (internal, i) => root.derive(`m/84'/1'/0'/${internal ? 1 : 0}/${i}`);
}
async function utxos(lim, check = () => {}) {
  check();
  const node = keys();
  const jobs = [];
  for (const internal of [false, true]) for (let i = 0; i < lim; i++) jobs.push([internal, i]);
  const lists = await Promise.all(jobs.map(async ([internal, i]) => {
    const n = node(internal, i);
    const p = btc.p2wpkh(n.publicKey, btc.TEST_NETWORK);
    const us = await fetch(`${T4_API}/address/${p.address}/utxo`).then((r) => r.json()).catch(() => []);
    check();
    return us.map((u) => ({ txid: u.txid, vout: u.vout, value: BigInt(u.value), script: p.script, priv: n.privateKey, confirmed: !!(u.status && u.status.confirmed) }));
  }));
  check();
  return lists.flat();
}
function drain(sel, changeNext, check = () => {}) {
  check();
  const node = keys();
  return async (address, sats, opts = null) => {
    check();
    const conf = (opts && Array.isArray(opts.utxos) ? opts.utxos : sel).filter((u) => u && u.confirmed);
    if (!conf.length) throw new Error('no confirmed BTC to move');
    const inSum = conf.reduce((n, u) => n + u.value, 0n);
    const feeFor = (nout) => BigInt(Math.ceil((10.75 + 68 * conf.length + 31 * nout + 12) * BTC_FEERATE));
    const tx = new btc.Transaction();
    for (const u of conf) tx.addInput({ txid: u.txid, index: u.vout, witnessUtxo: { script: u.script, amount: u.value } });
    tx.addOutputAddress(address, BigInt(sats), btc.TEST_NETWORK);
    const change = inSum - BigInt(sats) - feeFor(2);
    const reserve = opts && opts.reserve != null ? BigInt(opts.reserve) : 0n;
    if (reserve > 0n && (change < reserve || change <= BTC_DUST)) throw new Error('not enough BTC for the move, its fee, and exit reserve');
    if (change > BTC_DUST) tx.addOutputAddress(btc.p2wpkh(node(true, changeNext).publicKey, btc.TEST_NETWORK).address, change, btc.TEST_NETWORK);
    else if (inSum - BigInt(sats) < feeFor(1)) throw new Error('not enough BTC for the move and its fee');
    const psbt = tx.toPSBT(0);
    const privs = [], seen = new Set();
    for (const u of conf) { const k = [...u.priv].join(','); if (!seen.has(k)) { seen.add(k); privs.push(u.priv); } }
    return {
      psbtHex: Array.from(psbt, (b) => b.toString(16).padStart(2, '0')).join(''), txid: tx.id,
      finish: () => { check(); for (const k of privs) tx.sign(k); tx.finalize(); return { hex: tx.hex }; },
    };
  };
}
async function broadcast(hex) {
  const r = await fetch(`${T4_API}/tx`, { method: 'POST', body: hex });
  const t = (await r.text()).trim();
  if (!r.ok || !/^[0-9a-fA-F]{64}$/.test(t)) throw new Error(t || ('HTTP ' + r.status));
  return t;
}
// `cap`: the most the board carries, in sats (the band's room, src/ark-band.js), or none.
async function board({ lim = 20, changeNext = 0, cap = null, tag, generation } = {}) {
  const ark = A.ark, epoch = arkGeneration;
  const check = () => { if (epoch !== arkGeneration || ark !== A.ark || (tag != null && tag !== A.tag)) throw { code: WALLET_STOPPED_CODE, message: WALLET_STOPPED }; };
  const authorized = async () => {
    check();
    if (generation) {
      const r = await chrome.runtime.sendMessage({ scope: 'ui', method: 'wallet.check', params: { tag, generation } });
      check();
      if (!r?.ok) throw { code: WALLET_STOPPED_CODE, message: WALLET_STOPPED };
    }
  };
  await authorized(); check();
  if (!ark || !ark.isOpen() || ark.exitHolds?.()) return null;
  const sel = await utxos(Math.max(1, Math.min(200, Number(lim) || 20)), check); check();
  await authorized(); check();
  const r = await ark.board({ utxos: async () => { await authorized(); check(); return sel; },
    buildUnsigned: drain(sel, Number(changeNext) || 0, check),
    broadcast: async (hex) => { await authorized(); check(); const txid = await broadcast(hex); check(); return txid; },
    cap: cap == null ? null : BigInt(cap) });
  check();
  A.lastBoard = { at: Date.now(), value: r ? { txid: r.txid, amount: r.amount } : null };
  return A.lastBoard.value;
}

function need() { if (!A.ark || !A.ark.isOpen()) throw { message: 'the Bitcoin ark wallet is not open' }; return A.ark; }

async function handle(op, args) {
  switch (op) {
    case 'start': return await start(args);
    case 'stop': stop(); return true;
    case 'status': return { open: !!(A.ark && A.ark.isOpen()), figures: A.ark ? figuresWire(A.ark.figures()) : null, lastBoard: A.lastBoard, lastError: A.lastError };
    // The server's limits as the wallet last read them (vendor/btc-ark.js info()), or null before.
    case 'info': return A.ark && A.ark.isOpen() ? A.ark.info() : null;
    case 'run': return await need().run(String(args.command), args.args || {});
    case 'quote': return toWire(await need().quote(String(args.to), BigInt(args.sats || 0)));
    case 'max': { const m = await need().max(String(args.to)); return m == null ? null : String(m); }
    case 'send': return toWire(await need().send(String(args.to), BigInt(args.sats || 0)));
    // A payment the payee holds, followed to its end (vendor/btc-ark.js payOutcome).
    case 'payOutcome': return toWire(await need().payOutcome(String(args.hash), { untilMs: Math.min(120000, Number(args.untilMs) || 60000) }));
    case 'invoice': await need(); return await A.ark.invoice(String(args.sats), args.description || 'Receive');
    case 'received': return await need().received(String(args.hash));
    case 'ln': {
      // A trade's method names the wallet it is for (src/default-mode.js arkLightning `tag`): never
      // asked of another wallet's ark than the one it was asked for.
      if (args.tag !== undefined && args.tag !== A.tag) throw { code: WALLET_STOPPED_CODE, message: WALLET_STOPPED };
      const l = need().lightning();
      const m = String(args.method);
      if (!l || typeof l[m] !== 'function') throw { message: 'no such method ' + m };
      return toWire(await l[m](fromWire(args.args)));
    }
    case 'board': return await board(args);
    case 'name': return await name(args);
    // Developer mode's exit by hand: each coin priced, then the coins worth it taken out.
    case 'exitEstimate': return await need().exitEstimate();
    case 'exitStart': { const r = await need().exitStart(Array.isArray(args.vtxos) ? args.vtxos.map(String) : null); emit('arkBalance', figuresWire(A.ark.figures())); return r; }
    case 'exitStatus': return await need().exitStatus();
    default: throw { message: 'no operation ' + op };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id === chrome.runtime.id && msg?.scope === 'wallet-lifecycle') { stop(); return false; }
  if (!msg || msg.scope !== 'ark' || sender.id !== chrome.runtime.id) return;
  handle(msg.op, msg.args || {})
    .then((value) => sendResponse({ ok: true, value }))
    .catch((e) => {
      const message = (e && e.message) ? e.message : String(e);
      A.lastError = { at: Date.now(), message };
      sendResponse({ ok: false, error: { message, ...(e && e.code === WALLET_STOPPED_CODE ? { code: e.code } : {}) } });
    });
  return true;
});
