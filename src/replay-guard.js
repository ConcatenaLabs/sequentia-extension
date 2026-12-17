// Own-transaction apply and post-scan replay guard for Sequentia (vendor/own-txs.js).
//
// After every broadcast, the wallet holds the extracted Transaction directly so
// its balance and spendable coins update before the next scan. After every scan,
// replayPlan decides in one pass which recent own sends still apply (never over
// a coin spent by a transaction the wallet already holds). When a scan returns
// no update while an own send is left out against an unconfirmed spender, the
// explorer is asked for that spender (/tx/<id>, never /tx/<id>/status); a 404
// triggers one read from empty, guarded per spender so two gone spenders are
// each read once and an unreadable replay never prunes the guard. When the kit
// counts any coin twice (doubleCountCauses), one read from empty reconciles it.

import { replayNow, doubleCountCauses } from '../vendor/own-txs.js';

// Extract the kit Transaction from a finalized PSET, or pass a Transaction through.
export function ownTx(x) {
  return (x && typeof x.extractTx === 'function') ? x.extractTx() : x;
}

// Apply an own broadcast to `wollet` and log any failure cleanly instead of swallowing it.
export function applyOwnTx(wollet, txOrPset, where, warn = (...a) => console.warn(...a)) {
  try {
    const tx = ownTx(txOrPset);
    wollet.applyTransaction(tx);
    return true;
  } catch (e) {
    warn(`[engine] applyTransaction failed (${where}):`, (e && e.message) || e);
    return false;
  }
}

export const GONE_FETCH_TIMEOUT_MS = 10_000;
export const REBUILD_BACKOFF_BASE_MS = 30_000;
export const REBUILD_BACKOFF_MAX_MS = 5 * 60_000;

export function createSyncGuard({
  getWollet,
  getWalletGen = null,
  ring,
  toTx,
  esploraUrl,
  fetchImpl = (...a) => globalThis.fetch(...a),
  rebuildFromEmpty,
  warn = (...a) => console.warn(...a),
  fetchTimeoutMs = GONE_FETCH_TIMEOUT_MS,
  backoffBaseMs = REBUILD_BACKOFF_BASE_MS,
  backoffMaxMs = REBUILD_BACKOFF_MAX_MS,
  now = () => Date.now(),
}) {
  // Spenders a complete read from empty left held in no block: neither asked
  // about nor read for again while they stay such spenders. One that stops
  // being a candidate drops out; an unreadable replay does not prune this set.
  const _goneRead = new Set();

  // Double-count causes a complete read from empty left behind (coin|spenders).
  // Kept only while that coin stays counted twice with those spenders.
  const _rebuiltFor = new Set();

  // Bounded exponential backoff after a failed rebuildFromEmpty so a rate-limited
  // or unreachable explorer is not hammered on every sync.
  let _failStreak = 0;
  let _nextRebuildAt = 0;

  function staleGen(expectedGen) {
    return expectedGen != null && typeof getWalletGen === 'function' && getWalletGen() !== expectedGen;
  }

  function inBackoff() {
    return _nextRebuildAt > now();
  }
  function recordRebuildFailure() {
    _failStreak++;
    const delay = Math.min(backoffMaxMs, backoffBaseMs * (2 ** (_failStreak - 1)));
    _nextRebuildAt = now() + delay;
  }
  function clearBackoff() {
    _failStreak = 0;
    _nextRebuildAt = 0;
  }

  // The replay read against the wallet now without applying anything.
  // Returns null when the wallet or replay cannot be read.
  function replayView() {
    try {
      return replayNow(getWollet(), ring, toTx);
    } catch {
      return null;
    }
  }

  // Unconfirmed spenders of own sends left out by replayPlan, or null when the
  // replay cannot be read.
  function goneCandidates() {
    const rv = replayView();
    if (!rv) return null;
    return new Set(rv.plan.filter((q) => q.why === 'spent' && q.byHeight == null && q.by).map((q) => q.by));
  }

  // First candidate spender not in _goneRead that the explorer answers 404 for
  // at /tx/<id> (any other status or network error is not "gone").
  async function spenderGone(expectedGen = null) {
    if (staleGen(expectedGen)) return null;
    const cand = goneCandidates();
    if (!cand) return null;
    for (const id of [..._goneRead]) if (!cand.has(id)) _goneRead.delete(id);
    for (const id of cand) {
      if (staleGen(expectedGen)) return null;
      if (_goneRead.has(id)) continue;
      let timer = null;
      try {
        const opts = { cache: 'no-store' };
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          opts.signal = AbortSignal.timeout(fetchTimeoutMs);
        } else if (typeof AbortController !== 'undefined') {
          const ac = new AbortController();
          timer = setTimeout(() => ac.abort(), fetchTimeoutMs);
          opts.signal = ac.signal;
        }
        const r = await fetchImpl(esploraUrl + '/tx/' + id, opts);
        if (staleGen(expectedGen)) return null;
        if (r.status === 404) return id;
      } catch {} finally {
        if (timer != null) clearTimeout(timer);
      }
    }
    return null;
  }

  // After a scan with no update: a spender gone from the explorer triggers one
  // read from empty. Each gone spender that survives the read is added to
  // _goneRead without clearing other guarded spenders.
  async function readForGoneSpender(expectedGen = null) {
    if (staleGen(expectedGen) || inBackoff()) return false;
    const gone = await spenderGone(expectedGen);
    if (!gone || staleGen(expectedGen)) return false;
    warn('[sync] a transaction the wallet holds is no longer at the explorer (' + gone.slice(0, 8) + '…): reading the wallet again from empty');
    try {
      const rebuilt = await rebuildFromEmpty();
      if (rebuilt === false || staleGen(expectedGen)) return false;
      clearBackoff();
      const still = goneCandidates();
      if (still && still.has(gone)) _goneRead.add(gone);
      return true;
    } catch (e) {
      if (staleGen(expectedGen)) return false;
      recordRebuildFailure();
      warn('[sync] the read from empty did not finish; retrying after backoff:', (e && e.message) || e);
      return false;
    }
  }

  // After every scan: a coin the kit counts twice triggers a read from empty
  // unless a complete read already left that exact cause behind.
  async function checkDoubleCount(expectedGen = null) {
    if (staleGen(expectedGen)) return false;
    const w = getWollet();
    if (!w) return false;
    let causes = null;
    try {
      causes = doubleCountCauses(w, ring, toTx);
    } catch (e) {
      warn('[sync] the wallet could not be read for coins counted twice; the next sync checks again:', (e && e.message) || e);
      return false;
    }
    for (const c of [..._rebuiltFor]) if (!causes.includes(c)) _rebuiltFor.delete(c);
    if (!causes.some((c) => !_rebuiltFor.has(c))) return false;
    if (inBackoff()) return false;
    warn('[sync] coins counted unspent that the wallet spends, reading the wallet again from empty:', causes);
    try {
      const rebuilt = await rebuildFromEmpty();
      if (rebuilt === false || staleGen(expectedGen)) return false;
      clearBackoff();
      const wAfter = getWollet();
      if (!wAfter) return false;
      const after = doubleCountCauses(wAfter, ring, toTx);
      _rebuiltFor.clear();
      for (const c of after) _rebuiltFor.add(c);
      return true;
    } catch (e) {
      if (staleGen(expectedGen)) return false;
      recordRebuildFailure();
      warn('[sync] the read from empty did not finish; retrying after backoff:', (e && e.message) || e);
      return false;
    }
  }

  async function afterScan(hasUpdate, expectedGen = null) {
    if (staleGen(expectedGen)) return;
    if (!hasUpdate) await readForGoneSpender(expectedGen);
    if (staleGen(expectedGen) || !getWollet()) return;
    await checkDoubleCount(expectedGen);
  }

  function reset() {
    _goneRead.clear();
    _rebuiltFor.clear();
    clearBackoff();
  }

  return {
    replayView,
    goneCandidates,
    spenderGone,
    readForGoneSpender,
    checkDoubleCount,
    afterScan,
    reset,
    goneRead: () => [..._goneRead],
    rebuiltFor: () => [..._rebuiltFor],
    nextRebuildAt: () => _nextRebuildAt,
  };
}
