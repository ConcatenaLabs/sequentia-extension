// Where the staking flows keep their notes, per staking key, and what earlier versions of the
// extension kept that is dropped at the worker's start. Plain module (no wasm), so it is tested
// as it runs (test/stake-store.test.mjs); src/staking.js uses it.
import * as stakeRecords from '../vendor/stake-records.js';

/// What earlier versions of the extension kept to finish a join later, dropped for
/// every staking key at the worker's start (storage outlives a removed wallet): kept
/// per key (`<key>.<staker key>`) by the builds that kept them so, and under the bare
/// key by the released one, which held one join. Any coin such a join left at the
/// staking address is the wallet's like any other. Each key's drop leaves the
/// sentence its popup says once (`stakeRecords.takeNotice`); the released one's is
/// kept, with only its record's id and the script its payment paid, until a wallet
/// whose staking address that is opens. Answers how many were dropped.
const LEGACY_KEYS = ['swk.sequentia.pendingDelegation', 'swk.sequentia.retiredJoin'];
const LEGACY_HELD = 'ext.legacyJoinNotice';   // [{ earlier, script }]
export function dropLegacyJoins(base = globalThis.localStorage) {
  let dropped = 0;
  const keys = [];
  for (let i = 0; i < base.length; i++) { const k = base.key(i); if (k) keys.push(k); }
  const pubs = new Set();
  for (const k of keys) for (const l of LEGACY_KEYS) if (k.startsWith(l + '.')) pubs.add(k.slice(l.length + 1));
  for (const pub of pubs) {
    if (stakeRecords.dropLegacyJoin({ store: keyedStore(base, pub), stakerPublicKey: () => pub })) dropped++;
  }
  const bare = LEGACY_KEYS.map((k) => { try { return JSON.parse(base.getItem(k) || 'null'); } catch { return null; } });
  if (bare.some((v) => v != null)) {
    const v = bare[0] || bare[1];
    let script = null;
    try {
      if (v && v.authHex) {
        const outs = stakeRecords.parseTx(v.authHex).outputs;
        const o = v.coinVout != null ? outs[Number(v.coinVout)] : outs.find((x) => /^0014[0-9a-f]{40}$/.test(x.script));
        script = o ? o.script : null;
      }
    } catch { script = null; }
    let held = [];
    try { held = JSON.parse(base.getItem(LEGACY_HELD) || '[]'); } catch { held = []; }
    held.push({ earlier: (v && (v.createTxid || v.replaces)) || null, script });
    base.setItem(LEGACY_HELD, JSON.stringify(held));
    for (const k of LEGACY_KEYS) base.removeItem(k);
    dropped++;
  }
  return dropped;
}
// The released extension's dropped join, said to the wallet it belonged to (or, where
// its payment could not be read, to the first wallet opened).
export function claimLegacyNotice(ctx, base = globalThis.localStorage) {
  const pub = ctx.stakerPublicKey();
  if (!pub) return;
  let held = [];
  try { held = JSON.parse(base.getItem(LEGACY_HELD) || '[]'); } catch { return; }
  if (!held.length) return;
  const mine = held.filter((h) => !h.script || h.script === ctx.stakerScript());
  if (!mine.length) return;
  // As the shared module notes one (its notice list under the staking key: takeNotice says it once
  // the chain shows that join's record neither mined nor waiting).
  const key = `${stakeRecords.NOTICE_KEY}.${pub}`;
  let list = [];
  try { list = JSON.parse(ctx.store.getItem(key) || '[]'); } catch { list = []; }
  if (!Array.isArray(list)) list = [];
  const txid = /^[0-9a-f]{64}$/.test(String(mine[0].earlier)) ? mine[0].earlier : null;
  if (!list.some((n) => n && n.kind === 'earlier' && (n.txid ?? null) === txid)) list.push({ kind: 'earlier', txid });
  ctx.store.setItem(key, JSON.stringify(list));
  const rest = held.filter((h) => !mine.includes(h));
  if (rest.length) base.setItem(LEGACY_HELD, JSON.stringify(rest)); else base.removeItem(LEGACY_HELD);
}

/// Validate a cached/kept delegation record hint (`{ txid, vout }`): returns
/// `{ txid, vout }` only when `txid` is 64 lowercase hex characters and `vout`
/// is a non-negative safe integer, else `null`.
export function validKnownRecord(r) {
  if (!r || typeof r !== 'object') return null;
  if (typeof r.txid !== 'string' || !/^[0-9a-f]{64}$/.test(r.txid)) return null;
  const v = typeof r.vout === 'number'
    ? r.vout
    : (typeof r.vout === 'string' && /^\d+$/.test(r.vout) ? Number(r.vout) : NaN);
  return Number.isSafeInteger(v) && v >= 0 ? { txid: r.txid, vout: v } : null;
}

/// The store stake-records.js keeps its notes in. The last record sent and what the popup says
/// once are kept by that module itself under each staking key (`<key>.<staker key>`); what earlier
/// versions of the extension kept to finish a join (dropped at start: dropLegacyJoins) was kept
/// per staking key here, and is read so. `pub` may be a string or a getter function.
const PER_KEY = new Set(LEGACY_KEYS);
export function keyedStore(base, pub) {
  const k = (key) => (PER_KEY.has(key) ? `${key}.${(typeof pub === 'function' ? pub() : pub) || ''}` : key);
  return {
    getItem: (key) => base.getItem(k(key)),
    setItem: (key, v) => base.setItem(k(key), v),
    removeItem: (key) => base.removeItem(k(key)),
  };
}


/// Notes written under the earlier rules, before a note named the payment that funds its record
/// (`pay`, `payIns`: the shared module's R1): each is migrated at the first reading that can read
/// the coin its record spends, or dropped, by one rule.
/// - A note that names no coin (`spends`, written by builds before notes kept it) can be checked
///   against nothing: it is dropped, as no record of its could be told from another's.
/// - A move's or a leave's note spends the membership and needs no payment: `pay: null, payIns: []`.
/// - A join whose coin is in a block was funded by that coin alone: `pay: null, payIns: []`.
/// - Otherwise the coin's transaction is the join's payment: the note takes it and the coins it
///   spends from its bytes (the wallet's own transactions first, else the explorer's `/tx/<id>/hex`).
/// - A join whose coin's transaction neither the wallet nor the explorer knows names a payment no one
///   holds, so no record of it can ever be mined: the note is dropped.
/// - When the explorer does not answer, the note stays as it was, for the next reading.
/// Everything else in a note is kept (the shared module ignores the earlier rules' extra fields).
/// Notes kept as one value by the shared module (its NOTES_KEY) are its own, and are not touched.
/// `walletTxs`: [{ txid, hex }] or a lazy getter `() => [{ txid, hex }]` (only called when old notes exist).
export async function migrateOldNotes(ctx, walletTxs = []) {
  const pub = ctx.stakerPublicKey();
  if (!pub) return 0;
  const key = (k) => `${k}.${pub}`;
  const read = (k, d) => { try { const v = JSON.parse(ctx.store.getItem(key(k)) || 'null'); return v == null ? d : v; } catch { return d; } };
  const last = read(stakeRecords.LAST_RECORD_KEY, null);
  const earlier = read(stakeRecords.EARLIER_RECORDS_KEY, []);
  const all = [last, ...(Array.isArray(earlier) ? earlier : [])];
  const coinOk = (n) => n && n.spends && /^[0-9a-f]{64}$/.test(String(n.spends.txid)) && Number.isInteger(n.spends.vout);
  if (!all.some((n) => n && typeof n === 'object' && (!('payIns' in n) || !coinOk(n)))) return 0;
  const list = typeof walletTxs === 'function' ? walletTxs() : walletTxs;
  const txs = new Map((list || []).map((t) => [t.txid, t]));
  const answer = async (path, as) => {
    try { const r = await ctx.esplora(path); if (r.ok) return as === 'text' ? (await r.text()).trim() : await r.json(); return r.status === 404 ? false : null; }
    catch { return null; }
  };
  let changed = 0;
  const fix = async (n) => {
    if (!n || typeof n !== 'object') return n;
    if (!coinOk(n)) { changed++; return null; }
    if ('payIns' in n) return n;
    changed++;
    if (n.kind !== 'join') return { ...n, pay: null, payIns: [] };
    const st = await answer(`/tx/${n.spends.txid}/status`);
    if (st && st.confirmed) return { ...n, pay: null, payIns: [] };
    const mine = txs.get(n.spends.txid);
    const hex = mine && mine.hex ? mine.hex : await answer(`/tx/${n.spends.txid}/hex`, 'text');
    if (hex === false && st === false) return null;
    if (!hex) { changed--; return n; }
    try { return { ...n, pay: n.spends.txid, payIns: stakeRecords.parseTx(hex).inputs.map((i) => ({ txid: i.txid, vout: i.vout })) }; }
    catch { changed--; return n; }
  };
  const out = [];
  for (const n of all) { const m = await fix(n); if (m) out.push(m); }
  if (!changed) return 0;
  if (out.length) ctx.store.setItem(key(stakeRecords.LAST_RECORD_KEY), JSON.stringify(out[0]));
  else ctx.store.removeItem(key(stakeRecords.LAST_RECORD_KEY));
  if (out.length > 1) ctx.store.setItem(key(stakeRecords.EARLIER_RECORDS_KEY), JSON.stringify(out.slice(1)));
  else ctx.store.removeItem(key(stakeRecords.EARLIER_RECORDS_KEY));
  return changed;
}
