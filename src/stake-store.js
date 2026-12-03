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
  let held = [];
  try { held = JSON.parse(base.getItem(LEGACY_HELD) || '[]'); } catch { return; }
  if (!held.length) return;
  const mine = held.filter((h) => !h.script || h.script === ctx.stakerScript());
  if (!mine.length) return;
  // As the shared module notes one (its notice list under the staking key: takeNotice says it once
  // the chain shows that join's record neither mined nor waiting).
  const key = `${stakeRecords.NOTICE_KEY}.${ctx.stakerPublicKey()}`;
  let list = [];
  try { list = JSON.parse(ctx.store.getItem(key) || '[]'); } catch { list = []; }
  if (!Array.isArray(list)) list = [];
  const txid = /^[0-9a-f]{64}$/.test(String(mine[0].earlier)) ? mine[0].earlier : null;
  if (!list.some((n) => n && n.kind === 'earlier' && (n.txid ?? null) === txid)) list.push({ kind: 'earlier', txid });
  ctx.store.setItem(key, JSON.stringify(list));
  const rest = held.filter((h) => !mine.includes(h));
  if (rest.length) base.setItem(LEGACY_HELD, JSON.stringify(rest)); else base.removeItem(LEGACY_HELD);
}

/// The store stake-records.js keeps its notes in. The last record sent and what the popup says
/// once are kept by that module itself under each staking key (`<key>.<staker key>`); what earlier
/// versions of the extension kept to finish a join (dropped at start: dropLegacyJoins) was kept
/// per staking key here, and is read so.
const PER_KEY = new Set(LEGACY_KEYS);
export function keyedStore(base, pub) {
  const k = (key) => (PER_KEY.has(key) ? `${key}.${pub}` : key);
  return {
    getItem: (key) => base.getItem(k(key)),
    setItem: (key, v) => base.setItem(k(key), v),
    removeItem: (key) => base.removeItem(k(key)),
  };
}

