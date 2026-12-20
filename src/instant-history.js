// History's rows for what the wallet pays and is paid in seconds (default mode).
//
// A payment to a receive code, a coin taken in from the mailbox (a faucet coin too) and a payment to
// an address paid out of what the wallet holds for instant payments have no transaction of the
// wallet's own on the chain, so each is written down as it happens, per wallet. The web wallet keeps
// the same record (its instant-history.js); this is the extension's own, over chrome.storage, and
// the files copied from the web wallet stay untouched. Display only: nothing is paid or chosen from it.
//
// Payments to an address already have their own records (`ext.default.addressPayments`, with the
// stage each stands at); they are read here, not copied, and merged with these by time.
export const INSTANT_KEEP = 500;

// The words a row says, with none of how the money moves.
export const ROW_WORDS = Object.freeze({
  sent: 'Sent', sending: 'Sending', received: 'Received',
  notMade: 'Not sent', notMadeSub: 'Nothing left your wallet.', notArrived: 'Did not arrive',
});

const HEX64 = /^[0-9a-f]{64}$/;
const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };

// Whatever storage held, as a list of rows that can be shown: a corrupt record is an empty one.
export function cleanLog(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((r) => r && typeof r === 'object' && (r.dir === 'in' || r.dir === 'out')
    && typeof r.asset === 'string' && r.asset && big(r.atoms) > 0n && Number.isFinite(Number(r.at)))
    .map((r) => ({ ...r, atoms: String(big(r.atoms)), at: Number(r.at) }))
    .slice(-INSTANT_KEEP);
}

let seq = 0;
// A payment to a receive code, the moment it leaves. -> the list with it, or null when nothing to say.
export function addSent(list, { asset, atoms, fee = null }, at = Date.now()) {
  if (!asset || !(big(atoms) > 0n)) return null;
  const row = { id: `o${at}-${seq++}`, dir: 'out', at, asset: String(asset), atoms: String(big(atoms)) };
  if (fee && big(fee.atoms) > 0n) row.fee = { asset: String(fee.asset || asset), atoms: String(big(fee.atoms)) };
  return [...cleanLog(list), row].slice(-INSTANT_KEEP);
}

// A coin the mailbox accepted (`coin`: the host's leafArrived data). One row a coin, by its leaf id.
// A board is the wallet's own coin from the chain, which the chain's history already shows.
// -> the list with it, or null when it is not a payment or is written down already.
export function addArrival(list, coin, at = Date.now()) {
  if (!coin || coin.kind === 'board' || !HEX64.test(String(coin.asset || '').toLowerCase()) || !(big(coin.value) > 0n)) return null;
  const log = cleanLog(list);
  // A channel keeps one leaf id through every credit it takes: each credit is its own payment.
  if (coin.kind === 'channel') {
    return [...log, { id: `c${at}-${seq++}`, dir: 'in', at, asset: String(coin.asset).toLowerCase(), atoms: String(big(coin.value)) }].slice(-INSTANT_KEEP);
  }
  const leaf = coin.leaf_id ? String(coin.leaf_id) : null;
  if (leaf && log.some((r) => r.leaf === leaf)) return null;
  const row = { id: `i${at}-${seq++}`, dir: 'in', at, asset: String(coin.asset).toLowerCase(), atoms: String(big(coin.value)) };
  if (leaf) row.leaf = leaf;
  return [...log, row].slice(-INSTANT_KEEP);
}

// Every row to show, newest first: the log's, and the payments to an address (`payments`: the
// service worker's records) with the stage each stands at. A payment to an address whose
// transaction the chain's history holds (`onChain(txid)`) is shown there, not here.
export function instantRows(log, payments, onChain = () => false) {
  const rows = cleanLog(log).map((r) => ({ id: r.id, dir: r.dir, at: r.at, asset: r.asset, atoms: r.atoms, fee: r.fee || null, stage: r.dir === 'in' ? 'in' : 'sent' }));
  for (const p of Array.isArray(payments) ? payments : []) {
    if (!p || !p.offboard || !p.asset || !(big(p.atoms) > 0n)) continue;
    if (typeof p.txid === 'string' && HEX64.test(p.txid) && onChain(p.txid)) continue;
    const stage = ['made', 'not_made', 'reclaimed'].includes(p.stage) ? p.stage : 'pending';
    rows.push({ id: 'a' + p.offboard, dir: 'out', at: Number(p.at) || 0, asset: String(p.asset), atoms: String(big(p.atoms)),
      fee: big(p.fee) > 0n ? { asset: String(p.asset), atoms: String(big(p.fee)) } : null, stage });
  }
  return rows.sort((a, b) => b.at - a.at);
}

// A row as History shows it: the wording, and the amount (negative when it leaves, a payment that
// did not leave, "Not sent" and "Did not arrive", shown without a sign: nothing moved).
export function viewRow(r, metaOf) {
  const m = metaOf(r.asset) || { ticker: '', precision: 0 };
  const text = r.stage === 'in' ? ROW_WORDS.received : r.stage === 'sent' || r.stage === 'made' ? ROW_WORDS.sent
    : r.stage === 'pending' ? ROW_WORDS.sending : r.stage === 'not_made' ? ROW_WORDS.notMade : ROW_WORDS.notArrived;
  const moved = r.stage !== 'not_made' && r.stage !== 'reclaimed';
  const sign = r.dir === 'in' ? 1n : -1n;
  const atoms = String(moved ? sign * big(r.atoms) : big(r.atoms));
  const out = { instant: true, id: r.id, txid: null, height: null, timestamp: Math.floor(r.at / 1000), at: r.at,
    type: r.dir === 'in' ? 'incoming' : 'outgoing', text, stage: r.stage, moved,
    deltas: { [r.asset]: atoms }, display: [{ ticker: m.ticker, precision: m.precision || 0, atoms }] };
  if (r.stage === 'not_made') out.sub = ROW_WORDS.notMadeSub;
  return out;
}

// The chain's rows (as the engine lists them, newest first, the unconfirmed first) with the
// instant rows set in by time. A chain row keeps its place; an unconfirmed one is the newest.
export function mergeHistory(chain, rows, metaOf) {
  const out = [...(Array.isArray(chain) ? chain : [])];
  const when = (t) => (t.height == null ? Infinity : t.timestamp ? Number(t.timestamp) * 1000 : -Infinity);
  for (const r of rows) {
    const v = viewRow(r, metaOf);
    let i = 0;
    while (i < out.length && when(out[i]) > r.at) i++;
    out.splice(i, 0, v);
  }
  return out;
}
