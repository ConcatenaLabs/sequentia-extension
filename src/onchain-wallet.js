// The service worker's side of the default composer's on-chain covenant fills
// (sequentia-extension#96): what the web wallet's page does through user-onchain.js,
// done where the wallet keys and wollet live. The popup, background follower, and
// site-trade send a matched covenant fill request and get back a txid and input
// outpoints — never a key, mnemonic, or raw transaction.
//
// A fill goes out in two requests so its txid and ownInputs are persisted in the
// trade record before broadcast: 'take' verifies the live on-chain covenant UTXO,
// builds and signs the FILL, and holds it unsent; 'send' broadcasts it. One held
// and not sent within SEND_WITHIN_MS is dropped unsent.
//
// Every request is gated by `guard`: once that wallet is locked, switched, or
// invalidated, nothing more is read, signed, or broadcast for it.

import { EST_FILL_VSIZE, broadcastAnswer } from '../vendor/user-onchain.js';
import { makeCovenantHooks } from '../vendor/covenant-fill-host.js';
import { settleFill, planFillFromMatched } from '../vendor/covenant-order.js';
import { walletStopped, isWalletStopped } from './wallet-stopped.js';
import { ESPLORA, DEFAULT_FEERATE, EXCHANGE_RATE_SCALE } from './config.js';

export const SEND_WITHIN_MS = 60_000;
export const READ_TIMEOUT_MS = 20_000;
export const GUARD_POLL_MS = 500;
export const SPENT_HOLD_MS = 15 * 60_000;
// Upper bound on a caller-supplied ticket fee relative to the service worker's
// current fee estimate, allowing minor rate drift between quote and confirm while
// preventing fee-drain abuse.
export const MAX_FEE_MULTIPLIER = 2n;

const HEX64 = /^[0-9a-f]{64}$/;
const POS_INT = /^[0-9]+$/;

const ceilDiv = (a, b) => (a + b - 1n) / b;
const display = (h) => String(h).toLowerCase().match(/../g).reverse().join('');
const refused = (message) => Object.assign(new Error(message), { kind: 'refused' });
const wireError = (e) => ({
  message: String((e && e.message) ?? e),
  ...(e && e.kind ? { kind: e.kind } : {}),
  ...(e && e.code ? { code: e.code } : {}),
  ...(e && e.status != null ? { status: e.status } : {}),
});

function parsePositiveBig(v) {
  if (typeof v === 'bigint') return v > 0n ? v : null;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? BigInt(v) : null;
  if (typeof v === 'string' && POS_INT.test(v)) {
    const n = BigInt(v);
    return n > 0n ? n : null;
  }
  return null;
}

function truthyFlag(...vs) {
  for (const v of vs) if (v === true || v === 'true' || v === 1) return true;
  return false;
}

function outpointKey(u) {
  if (!u) return '';
  if (typeof u.outpoint === 'function') {
    const op = u.outpoint();
    return op.txid().toString() + ':' + op.vout();
  }
  return u.txid + ':' + u.vout;
}

// io: {
//   wasm: { buildCovenantFillTx, scriptToAddress, Transaction },
//   wollet() -> LWK Wollet, network() -> LWK Network, mnemonic() -> phrase,
//   receiveAddress() -> transparent address string,
//   withWollet(fn) -> runs fn with exclusive access to wollet,
//   holdOwnTx(tx, where, gen) -> applies & notes broadcast tx on wollet,
//   walletGen() -> current generation number,
//   walletKey?() -> stable wallet identifier for spent-coin tracking,
//   sync() -> triggers background wallet sync after broadcast,
//   onchainLess(asset, atoms, guard) -> atoms less pending boards,
//   frozenOnchain?(asset, guard) -> frozen on-chain atoms for asset,
//   feeRate(asset) -> BigInt fee rate (throws when unpriced),
//   feerate?: DEFAULT_FEERATE, rateScale?: EXCHANGE_RATE_SCALE,
//   fetchFn?(url, init), now?()
// }
export function makeOnchainWallet(io) {
  const now = io.now || (() => Date.now());
  const fetchFn = io.fetchFn || ((...a) => fetch(...a));
  const feerate = BigInt(io.feerate ?? DEFAULT_FEERATE);
  const rateScale = BigInt(io.rateScale ?? EXCHANGE_RATE_SCALE);
  const withWollet = io.withWollet || ((fn) => Promise.resolve().then(fn));
  const walletKey = () => (io.walletKey ? String(io.walletKey() || '') : String(io.walletGen ? io.walletGen() : 'default'));

  const spent = new Map();     // walletKey -> Map(txid:vout -> { at, uncertain })
  const pending = new Map();   // id -> { send, drop, done, guard }
  let seq = 0;
  let takes = Promise.resolve();

  const check = (guard) => { if (!guard()) throw walletStopped(); };

  async function bounded(guard, url, init, read) {
    const ctl = new AbortController();
    let stop;
    const ended = new Promise((_, rej) => { stop = (why) => { ctl.abort(why); rej(why); }; });
    ended.catch(() => {});
    const timer = setTimeout(() => stop(Object.assign(new Error('timed out: ' + url), { name: 'TimeoutError' })), READ_TIMEOUT_MS);
    const watch = guard ? setInterval(() => { if (!guard()) stop(walletStopped()); }, GUARD_POLL_MS) : null;
    const outer = init && init.signal;
    const onOuter = () => stop(outer.reason || new Error('aborted'));
    if (outer) { if (outer.aborted) onOuter(); else outer.addEventListener('abort', onOuter, { once: true }); }
    try {
      if (guard && !guard()) throw walletStopped();
      return await Promise.race([ended, (async () => read(await fetchFn(url, { ...init, signal: ctl.signal })))()]);
    } finally {
      clearTimeout(timer);
      if (watch) clearInterval(watch);
      if (outer) outer.removeEventListener('abort', onOuter);
    }
  }

  function feeFor(payAsset) {
    const asset = String(payAsset || '').toLowerCase();
    if (!HEX64.test(asset)) throw refused('refused: invalid pay asset');
    const rate = BigInt(io.feeRate(asset));
    if (rate <= 0n) throw new Error('no fee rate for the asset paid');
    const reference = (feerate * EST_FILL_VSIZE) / 1000n;
    const atoms = ceilDiv(reference * rateScale, rate);
    if (atoms <= 0n) throw new Error('no fee rate for the asset paid');
    return { asset, atoms };
  }

  // Exclude coins that an in-flight or just-broadcast FILL spent until the wallet's
  // own UTXO list drops them (or SPENT_HOLD_MS elapses on an uncertain broadcast).
  function unspent(utxos) {
    const list = utxos || [];
    const key = walletKey();
    const mine = spent.get(key);
    if (!mine) return list;
    const have = new Set(list.map(outpointKey));
    for (const [k, e] of mine) {
      if (!have.has(k) || (e.uncertain && now() - e.at > SPENT_HOLD_MS)) mine.delete(k);
    }
    if (!mine.size) spent.delete(key);
    return list.filter((u) => !mine.has(outpointKey(u)));
  }

  // Explicit spendable on-chain balance for `asset`: sums explicit UTXOs (excluding
  // in-flight spent inputs), subtracts pending boards and issuer-frozen on-chain atoms.
  async function balance({ asset }, guard) {
    const hex = String(asset || '').toLowerCase();
    if (!HEX64.test(hex)) return '0';
    const explicit = await withWollet(() => {
      check(guard);
      const w = io.wollet();
      if (!w) throw walletStopped();
      let sum = 0n;
      for (const u of unspent(w.utxos())) {
        try {
          const sec = u.unblinded();
          if (sec.asset().toString() !== hex) continue;
          if (sec.isExplicit && !sec.isExplicit()) continue;
          sum += BigInt(sec.value());
        } catch {}
      }
      return sum;
    });
    check(guard);
    const less = io.onchainLess ? BigInt(await io.onchainLess(hex, explicit, guard)) : explicit;
    check(guard);
    const frozen = io.frozenOnchain ? BigInt(await io.frozenOnchain(hex, guard)) : 0n;
    check(guard);
    const avail = less - frozen;
    return String(avail > 0n ? avail : 0n);
  }

  function validateTake({ matched, fee: shown }) {
    if (!matched || typeof matched !== 'object') throw refused('refused: missing covenant fill terms');
    if (!truthyFlag(matched.resting_is_covenant, matched.restingIsCovenant)) {
      throw refused('refused: matched order is not a covenant');
    }
    const ct = matched.covenant || matched.Covenant;
    if (!ct || typeof ct !== 'object') throw refused('refused: matched order is missing covenant terms');
    const assetAInt = String(ct.asset_a || ct.assetA || '').toLowerCase();
    const assetBInt = String(ct.asset_b || ct.assetB || '').toLowerCase();
    const covTxid = String(ct.covenant_txid || ct.covenantTxid || '').toLowerCase();
    const rawVout = ct.covenant_vout ?? ct.covenantVout;
    const covVout = (typeof rawVout === 'number' || (typeof rawVout === 'string' && POS_INT.test(rawVout))) ? Number(rawVout) : NaN;
    if (!HEX64.test(assetAInt) || !HEX64.test(assetBInt) || !HEX64.test(covTxid)) {
      throw refused('refused: malformed covenant identifiers');
    }
    if (!Number.isSafeInteger(covVout) || covVout < 0) {
      throw refused('refused: malformed covenant vout');
    }
    const fillBase = parsePositiveBig(matched.fill_base_amount ?? matched.fillBaseAmount);
    const claimedLocked = parsePositiveBig(matched.covenant_locked ?? matched.covenantLocked);
    if (!fillBase || !claimedLocked || fillBase > claimedLocked) {
      throw refused('refused: invalid covenant fill amount');
    }
    const recv = display(assetAInt);
    const pay = display(assetBInt);
    if (pay === recv) throw refused('refused: covenant pay and receive assets must differ');

    let expected;
    try { expected = feeFor(pay); } catch (e) { throw refused('refused: ' + String((e && e.message) || e)); }
    let chosenFee = expected;
    if (shown != null) {
      if (typeof shown !== 'object' || String(shown.asset || '').toLowerCase() !== pay) {
        throw refused('refused: fill fee must be paid in the trade pay asset');
      }
      const shownAtoms = parsePositiveBig(shown.atoms);
      if (!shownAtoms) throw refused('refused: invalid fill fee amount');
      if (shownAtoms > expected.atoms * MAX_FEE_MULTIPLIER) {
        throw refused('refused: fill fee exceeds current rate bound');
      }
      chosenFee = { asset: pay, atoms: shownAtoms };
    }
    return { matched, ct, assetAInt, assetBInt, covTxid, covVout, fillBase, recv, pay, chosenFee };
  }

  // Builds, verifies against the live chain output, signs, and holds the FILL unsent
  // until 'send' is called. -> { id, txid, ownInputs }
  function take(params, guard) {
    const v = validateTake(params || {});
    return new Promise((answer, refuse) => {
      takes = takes.then(async () => {
        check(guard);
        const id = 'oc' + (++seq) + '.' + now();
        let open, shut, txid = null, ownInputs = null, builtGen = null, timer = null, settled = false;
        const gate = new Promise((res, rej) => { open = res; shut = rej; });
        gate.catch(() => {});

        // Fetch and verify the live covenant UTXO (and check it is still unspent) on
        // Esplora BEFORE touching wollet or signing (fail closed on missing, blinded,
        // undisclosed-asset, wrong-asset, under-funded, already-spent, or mismatched SPK).
        const [liveOut, outspend] = await Promise.all([
          bounded(guard, `${ESPLORA}/tx/${v.covTxid}`, { cache: 'no-store' }, async (r) => {
            if (r.status === 404) throw refused('refused: that order is not on the chain any more');
            if (!r.ok) { const e = new Error(`explorer /tx/${v.covTxid}: HTTP ${r.status}`); e.status = r.status; throw e; }
            const tx = await r.json();
            const o = tx && Array.isArray(tx.vout) ? tx.vout[v.covVout] : null;
            if (!o || !o.scriptpubkey || o.value == null) {
              throw refused('refused: that order output is missing or blinded on the chain');
            }
            if (!o.asset || String(o.asset).toLowerCase() !== v.recv) {
              throw refused('refused: that order output does not hold the expected asset');
            }
            const held = parsePositiveBig(o.value);
            if (!held || v.fillBase > held) {
              throw refused('refused: that order holds less than this fill now');
            }
            return { spkHex: String(o.scriptpubkey).toLowerCase(), locked: held };
          }),
          bounded(guard, `${ESPLORA}/tx/${v.covTxid}/outspend/${v.covVout}`, { cache: 'no-store' }, async (r) => {
            if (!r.ok) { const e = new Error(`explorer /tx/${v.covTxid}/outspend/${v.covVout}: HTTP ${r.status}`); e.status = r.status; throw e; }
            const j = await r.json();
            if (!j || typeof j !== 'object' || typeof j.spent !== 'boolean') {
              throw new Error(`explorer /tx/${v.covTxid}/outspend/${v.covVout}: malformed response`);
            }
            return j;
          }),
        ]);
        check(guard);
        if (outspend.spent === true) {
          throw refused('refused: that order was already taken or cancelled');
        }

        // Pre-verify covenant taptree, NUMS internal key, scriptPubKey equality, and exact
        // asset/amount invariants before reading any wallet secrets or signing.
        const liveMatched = { ...v.matched, covenant_locked: String(liveOut.locked) };
        let pre;
        try {
          pre = planFillFromMatched(liveMatched, liveOut.spkHex, {});
          if (pre.covenantAsset !== v.assetAInt || pre.creditAsset !== v.assetBInt) {
            throw new Error('covenant assets do not match order terms');
          }
        } catch (e) {
          throw refused('refused: ' + String((e && e.message) || e));
        }

        // Enforce the same pending-board and frozen-balance deductions as balance() before
        // signing so a board or freeze between quote and confirm cannot be bypassed.
        const avail = BigInt(await balance({ asset: v.pay }, guard));
        const totalNeed = BigInt(pre.creditValue) + v.chosenFee.atoms;
        if (avail < totalNeed) {
          throw refused('refused: insufficient available on-chain balance for this fill');
        }

        const esploraPost = (path, init) => bounded(guard, ESPLORA + path, init, async (r) => ({
          ok: r.ok, status: r.status, text: () => r.text(),
        }));

        const done = (async () => {
          const hooks = {
            fetchUtxoSpk: async () => liveOut.spkHex,
            fetchUtxoValue: async () => liveOut.locked,
            buildCovenantFillTx: async (recipe) => withWollet(async () => {
              check(guard);
              const w = io.wollet();
              const net = io.network();
              const phrase = io.mnemonic();
              if (!w || !net || !phrase) throw walletStopped();
              builtGen = io.walletGen ? io.walletGen() : null;
              const recvAddr = io.receiveAddress();
              const wolletProxy = {
                utxos: () => unspent(w.utxos()),
                address: (...a) => w.address(...a),
              };
              const baseHooks = makeCovenantHooks({
                wasm: io.wasm,
                wollet: wolletProxy,
                network: net,
                mnemonic: phrase,
                esploraFetch: esploraPost,
                receiveAddress: () => recvAddr,
                fee: { asset: v.chosenFee.asset, atoms: v.chosenFee.atoms },
              });
              let built;
              try {
                built = await baseHooks.buildCovenantFillTx(recipe);
              } catch (e) {
                if (isWalletStopped(e)) throw e;
                throw refused('refused: ' + String((e && e.message) || e));
              }
              if (!built || !built.rawHex || !HEX64.test(String(built.txid || '').toLowerCase())) {
                throw refused('refused: could not assemble covenant FILL');
              }
              txid = String(built.txid).toLowerCase();
              ownInputs = Array.isArray(built.ownInputs)
                ? built.ownInputs.map((i) => ({ txid: String(i.txid), vout: Number(i.vout) }))
                : [];
              return built;
            }),
            broadcast: async (rawHex) => {
              timer = setTimeout(() => shut(refused('refused: the trade was not sent in time')), SEND_WITHIN_MS);
              const watch = setInterval(() => { if (!guard()) shut(walletStopped()); }, GUARD_POLL_MS);
              settled = true;
              answer({ id, txid, ownInputs });
              try {
                await gate;
                check(guard);
              } catch (e) {
                if (!isWalletStopped(e) && !e.kind) e.kind = 'refused';
                throw e;
              } finally {
                clearTimeout(timer);
                clearInterval(watch);
              }

              // Mark funding inputs as potentially spent before broadcast so no concurrent
              // build can reuse them if the network answer is delayed or ambiguous.
              const wKey = walletKey();
              const mine = spent.get(wKey) || new Map();
              const at = now();
              const marked = (ownInputs || []).map(outpointKey).filter(Boolean);
              for (const k of marked) mine.set(k, { at, uncertain: true });
              if (marked.length) spent.set(wKey, mine);

              const noteBroadcast = async () => {
                for (const k of marked) { const e = mine.get(k); if (e) e.uncertain = false; }
                try {
                  if (io.holdOwnTx && io.wasm && io.wasm.Transaction) {
                    const tx = new io.wasm.Transaction(rawHex);
                    await withWollet(() => { io.holdOwnTx(tx, 'onchain-fill', builtGen); });
                  }
                } catch {}
                if (io.sync) Promise.resolve().then(() => io.sync()).catch(() => {});
              };

              try {
                const res = await bounded(guard, `${ESPLORA}/tx`, { method: 'POST', body: rawHex }, async (r) => ({
                  ok: r.ok, status: r.status, text: await r.text(),
                }));
                const txt = String(res.text || '').trim();
                if (!res.ok) {
                  // Only 4xx answers carry a node refusal; 5xx gateway/upstream errors leave the
                  // broadcast outcome unknown and must not be classified as refused.
                  if (res.status >= 400 && res.status < 500) throw new Error(`broadcast failed: ${txt}`);
                  throw new Error(`explorer /tx: HTTP ${res.status}`);
                }
                await noteBroadcast();
                // Always trust the locally computed txid of the signed transaction rather than
                // letting an explorer response replace the tracked transaction identity.
                return txid;
              } catch (e) {
                if (isWalletStopped(e)) throw e;
                // A FILL already mined in a block succeeded (never release its inputs as refused).
                if (/already in block ?chain|already confirmed/i.test(String((e && e.message) || e))) {
                  await noteBroadcast();
                  return txid;
                }
                const vAns = broadcastAnswer(e, txid);
                if (vAns.txid) {
                  await noteBroadcast();
                  return vAns.txid;
                }
                if (vAns.error && vAns.error.kind === 'refused') {
                  for (const k of marked) mine.delete(k);
                  if (!mine.size && spent.get(wKey) === mine) spent.delete(wKey);
                }
                throw vAns.error;
              }
            },
          };
          const r = await settleFill(liveMatched, hooks);
          return { txid: r.txid };
        })();

        pending.set(id, {
          done,
          guard,
          send: () => open(),
          drop: () => shut(refused('refused: the trade was dropped')),
        });
        // Hold the serialization queue until this fill finishes (sent, dropped, or failed).
        await done.catch((e) => {
          pending.delete(id);
          if (!settled) refuse(e);
        });
      }).catch((e) => refuse(e));
    });
  }

  async function send({ id }, guard) {
    const p = pending.get(id);
    if (!p) throw refused('refused: the trade was not sent in time');
    pending.delete(id);
    try { check(guard); check(p.guard); } catch (e) { p.drop(); throw e; }
    p.send();
    return await p.done;
  }

  const ops = {
    balance,
    fee: ({ asset }) => {
      const f = feeFor(asset);
      return { asset: f.asset, atoms: String(f.atoms) };
    },
    take,
    send,
    drop: ({ id }) => {
      const p = pending.get(id);
      if (p) { pending.delete(id); p.drop(); }
      return true;
    },
  };

  // -> { ok: true, value } | { ok: false, error }; a wallet stopped throws.
  return async function ask(method, params, guard) {
    if (!guard() && (method === 'send' || method === 'drop')) ops.drop(params || {});
    check(guard);
    if (!Object.prototype.hasOwnProperty.call(ops, method)) throw new Error('no such request: ' + method);
    try {
      const value = await ops[method](params || {}, guard);
      check(guard);
      return { ok: true, value };
    } catch (e) {
      if (isWalletStopped(e)) throw e;
      return { ok: false, error: wireError(e) };
    }
  };
}
