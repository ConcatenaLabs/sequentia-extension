// The cached Lightning summary (`ext.lnSum`), kept honest (#158).
//
// A summary read while a hosted node is reconnecting used to replace the cache with what that
// node's missing channels add up to: nothing. The user's Lightning balance vanished until the
// 60 s cache aged out. Now each node's share is kept apart, and a node that did not answer
// keeps its last known share while every node that did answer is taken as it said, an honest
// zero included. The cache is bound to the wallet it was read for.

export const KEY = 'ext.lnSum';
export const cacheKey = (tag) => KEY + '.' + tag;
export const MAX_AGE_MS = 60_000;

const isObj = (o) => o && typeof o === 'object';

// The node keys a status read says did not answer. The hosted service reports a device's own
// node only when it answered: a node it could not read is OMITTED from `provisioned_nodes`, not
// marked. So a node the wallet asked about (`requested`) and does not find there did not answer.
// A node that is listed, but says it is not running, not synced, or carries an error, did not
// answer either. A node listed with no channels answered: that is an honest zero.
const DOWN = /^(booting|starting|connecting|reconnecting|syncing|offline|down|unreachable|error|failed|timeout)/i;
const lc = (k) => String(typeof k === 'object' && k ? (k.key ?? k.node_key ?? '') : (k ?? '')).toLowerCase();
export function unansweredNodes(status, requested) {
  const out = new Set();
  if (!isObj(status)) return [];
  const add = (k) => { const v = lc(k); if (v) out.add(v); };
  for (const k of [].concat(status.unreachable_nodes || [], status.node_errors && !Array.isArray(status.node_errors) ? Object.keys(status.node_errors) : (status.node_errors || []))) add(k);
  const listed = new Set();
  for (const n of [].concat(status.provisioned_nodes || [], status.nodes || [])) {
    if (!isObj(n)) continue;
    listed.add(lc(n));
    if (n.ok === false || n.answered === false || n.unreachable === true || n.running === false || n.synced === false
      || n.error || (typeof n.status === 'string' && DOWN.test(n.status))) add(n);
  }
  for (const k of requested || []) { const v = lc(k); if (v && !listed.has(v)) out.add(v); }
  out.delete('');
  return [...out];
}

// The summary the wallet shows: `next` read just now, with the last known share of each node
// that did not answer carried over from `prev`.
export function mergeSummary(prev, next) {
  if (!isObj(next)) return prev || { deployed: false, perKind: {} };
  if (next.unreachable) return isObj(prev) ? prev : next;       // nothing was read: what was known stands
  if (!next.deployed) return { deployed: false, perKind: {} };
  const down = new Set((next.unanswered || []).map((k) => String(k).toLowerCase()));
  const perKind = {};
  for (const [kind, e] of Object.entries(next.perKind || {})) perKind[kind] = { ...e, nodes: { ...(e.nodes || {}) } };
  if (down.size && isObj(prev) && isObj(prev.perKind)) {
    for (const [kind, old] of Object.entries(prev.perKind)) {
      for (const [nk, share] of Object.entries(old.nodes || {})) {
        if (!down.has(nk.toLowerCase())) continue;
        const e = perKind[kind] || (perKind[kind] = { units: '0', channels: 0, nodes: {} });
        e.nodes[nk] = share;                                    // an unanswered node's partial read is not trusted
      }
    }
    for (const e of Object.values(perKind)) {
      if (!Object.keys(e.nodes).length) continue;
      let units = 0n, channels = 0;
      for (const s of Object.values(e.nodes)) { units += BigInt(s.units || 0); channels += Number(s.channels || 0); }
      e.units = units.toString(); e.channels = channels;
    }
  }
  const out = { deployed: true, perKind };
  const stale = [...down].filter((k) => Object.values(perKind).some((e) => k in (e.nodes || {})));
  if (stale.length) out.stale = stale;
  return out;
}

// The cache as stored: { v, at, tag }. Another wallet's is no cache at all.
export async function readCache(get, tag) {
  const c = await get(cacheKey(tag)).catch(() => null) || await get(KEY).catch(() => null);
  if (!isObj(c) || !isObj(c.v)) return null;
  if (!tag || c.tag !== tag) return null;
  return c;
}

// Bumped by every clear (lock, switch, removal): a read that began before one is not for the
// wallet that follows, nor for the one that was locked.
let epoch = 0;
let wipeEpoch = 0;
export function invalidate() { epoch++; }
export async function wipe(del, tag) {
  invalidate();
  wipeEpoch++;
  await del(KEY);
  if (tag) await del(cacheKey(tag));
}
// Reads are numbered as they begin; a read never overwrites what a later-started one has written.
let started = 0;
let applied = 0;

export function clearCache(del) {
  epoch++;
  return Promise.resolve(del(KEY)).catch(() => {});
}

// Read again and merge into the cache. Never writes for a wallet that is no longer the one the
// read began for (the lock, a removal or a switch in between), nor over a newer read's result.
//   io: { get, set, del }          storage of the one key
//   summarize(): the live summary   tagNow(): the current wallet's tag
//   isOpen(): whether a wallet is open and unlocked now (default: yes)
export async function refresh({ io, summarize, tagNow, isOpen = () => true, now = Date.now }) {
  const ep = epoch, wp = wipeEpoch, seq = ++started;
  const tag = await tagNow();
  const before = await readCache(io.get, tag);
  const fresh = await summarize();
  const stale = async () => ep !== epoch || !(await isOpen()) || (await tagNow()) !== tag;
  if (await stale()) return before ? before.v : null;          // locked, removed or switched under the read
  const cached = await readCache(io.get, tag);                  // what a read that finished meanwhile wrote
  if (await stale()) return null;
  // Checked synchronously right before committing so no await sits between this guard and `applied = seq`.
  if (seq < applied) {
    const latest = await readCache(io.get, tag);
    return latest ? latest.v : (cached ? cached.v : (before ? before.v : null));
  }
  const v = mergeSummary(cached && cached.v, fresh);
  applied = seq;
  await io.set(cacheKey(tag), { v, at: now(), tag });
  await io.del(KEY);
  if (wp !== wipeEpoch) await Promise.resolve(io.del(cacheKey(tag))).catch(() => {});   // a clear raced the write
  return v;
}
