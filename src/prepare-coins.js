// prepareCoins({ coins: [{ asset, amount }] }) — makes sure the wallet holds at least `amount` atoms
// of each `asset` as coins on the chain in the clear, which a transaction a site composes from
// `getUtxos` can spend (doc/PROVIDER.md). What the wallet keeps elsewhere (as leaves, which is
// where a wallet in user mode keeps what it receives) is moved to its own address, on the
// person's approval only, and waited for.
//
// The module holds the contract; the router hands it the wallet's parts (`deps`), so it is tested
// without a chrome or a node:
//   deps.onchain(asset) -> atoms the chain holds spendable now (bigint)
//   deps.quote(asset, atoms) -> { fee: { asset, atoms } | null } for moving that to the wallet's
//        own address, or throws the wallet's own sentence when it cannot be made now; null when
//        this wallet has no other rail to move from
//   deps.approve({ shortfalls, site }, signal) -> resolves once the person approves, rejects
//        otherwise (and withdraws its prompt when `signal` aborts)
//   deps.move(asset, atoms) -> starts the move to the wallet's own address
//   deps.isSameWallet() -> true while the wallet is unlocked, is the one the request came from, and
//        the site is still connected
//   deps.wait(needs, same, signal) -> resolves once every need is on the chain, rejects on timeout or
//        when same() turns false (checked on every poll); `signal` aborts its sleep between polls
//   deps.short(asset, atoms) -> the sentence for a wallet that cannot move it (nothing is held
//        elsewhere, or developer mode)

export const MAX_COINS = 32;
const ASSET = /^[0-9a-f]{64}$/;

// The site's list, read strictly: one entry per asset (a repeated asset's amounts are added), each
// a 64-hex asset id and a positive whole number of atoms. Anything else is refused outright.
export function readCoins(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('coins must be a list of { asset, amount }');
  if (raw.length > MAX_COINS) throw new Error('coins is limited to ' + MAX_COINS + ' entries');
  const sums = new Map();
  for (const c of raw) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('coins must be a list of { asset, amount }');
    if (typeof c.asset !== 'string') throw new Error('asset must be a 64-hex asset id');
    const asset = c.asset.toLowerCase();
    if (!ASSET.test(asset)) throw new Error('asset must be a 64-hex asset id');
    const a = c.amount;
    if (!((typeof a === 'string' && /^\d{1,30}$/.test(a)) || (typeof a === 'number' && Number.isSafeInteger(a) && a > 0))
        || BigInt(a) <= 0n) throw new Error('amount must be a positive number of atoms');
    sums.set(asset, (sums.get(asset) || 0n) + BigInt(a));
  }
  return [...sums].map(([asset, atoms]) => ({ asset, atoms }));
}

// One request at a time: a second call while one waits on the person or the network is refused,
// never queued behind a window the person may not have seen.
let busy = false;

// Every request in flight is cancelled at once when the wallet is locked, switched or removed
// (the router wires this to the wallet-change hook): its approval is withdrawn, its poll sleep
// ends, and the slot is free again without waiting for the next poll.
// With an origin, only that site's request; with none (lock, switch, removal), every one.
const active = new Map();
export function cancelPrepareCoins(origin) {
  for (const [c, o] of [...active]) if (origin === undefined || o === origin) c.abort();
}

// A sleep that ends early, its timer cleared, when `signal` aborts.
export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const done = () => { clearTimeout(t); if (signal) signal.removeEventListener('abort', done); resolve(); };
    const t = setTimeout(done, ms);
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

const GONE = 'The wallet was locked, switched or disconnected, so nothing more was moved. Check your balance before trying again.';
const GONE_EARLY = 'The wallet was locked, switched or disconnected before anything moved. Nothing was spent: ask again.';

export async function prepareCoins(rawCoins, site, deps) {
  const coins = readCoins(rawCoins);
  const same = async () => !!(await deps.isSameWallet());
  const short = [];
  for (const c of coins) {
    const have = BigInt(await deps.onchain(c.asset));
    if (have < c.atoms) short.push({ asset: c.asset, atoms: c.atoms - have, need: c.atoms });
  }
  if (!short.length) return { moved: [] };
  if (busy) throw new Error('another request to get coins ready is waiting; try again once it is done');
  busy = true;
  const ctl = new AbortController();
  active.set(ctl, site);
  const moved = [];
  // `p` as it settles, or the gone-sentence the moment the wallet changes under it.
  const unlessGone = async (p) => {
    const gone = () => new Error(moved.length ? GONE : GONE_EARLY);
    let off;
    const cancelled = new Promise((_, reject) => {
      if (ctl.signal.aborted) return reject(gone());
      off = () => reject(gone());
      ctl.signal.addEventListener('abort', off, { once: true });
    });
    try { return await Promise.race([p, cancelled]); }
    catch (e) { throw ctl.signal.aborted ? gone() : e; }
    finally { ctl.signal.removeEventListener('abort', off); }
  };
  try {
    if (!(await same())) throw new Error(GONE_EARLY);
    // Quoted before anything is asked: a move that cannot be made is refused without a window.
    const shortfalls = [];
    for (const s of short) {
      const q = await deps.quote(s.asset, s.atoms);
      if (!q) throw new Error(deps.short(s.asset, s.atoms));
      shortfalls.push({ asset: s.asset, atoms: s.atoms, fee: q.fee && BigInt(q.fee.atoms) > 0n ? { asset: q.fee.asset || s.asset, atoms: BigInt(q.fee.atoms) } : null });
    }
    await unlessGone(deps.approve({ shortfalls, site }, ctl.signal));
    for (const s of shortfalls) {
      if (!(await same())) throw new Error(moved.length ? GONE : GONE_EARLY);
      // Awaited outside any race: `busy` stays held until this write has settled, however the
      // request was cancelled meanwhile, so two moves can never overlap.
      try { await deps.move(s.asset, s.atoms); }
      catch (e) {
        if (!moved.length) throw e;
        throw new Error('Some of these coins were already moved, and the rest could not be moved. Check your balance before trying again.');
      }
      moved.push({ asset: s.asset, amount: String(s.atoms) });
    }
    // Every asked-for asset, not only the ones that were short: one that was enough may have been
    // spent while the person decided or the move settled.
    await unlessGone(deps.wait(coins.map((c) => ({ asset: c.asset, atoms: c.atoms })), same, ctl.signal));
    for (const c of coins) {
      if (BigInt(await deps.onchain(c.asset)) < c.atoms) throw new Error('These coins are no longer all on the chain: check your balance before asking again.');
    }
    if (!(await same())) throw new Error(GONE);
    return { moved };
  } finally { active.delete(ctl); busy = false; }
}
