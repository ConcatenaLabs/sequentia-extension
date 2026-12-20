// Room to receive over Lightning, asked for before anything is paid (#157).
//
// A swap or an invoice first asks the service for inbound room (seqlnChannelInbound). The service
// may refuse, usually because it cannot fund a channel just now. That refusal was swallowed, the
// swap went on, committed the wallet's side to the maker's hold, and failed there with an opaque
// temporary node failure. A refusal now stops the work, unless a channel the wallet already has
// can take the whole amount: one payment travels through one channel, so the sum of several
// channels' room is not room.

// A channel that can take a payment: CHANNELD_NORMAL, and owned by a running daemon. The service
// reports `owner: null` for a channel whose channeld has died; CLN still calls it NORMAL, and it
// cannot move an HTLC. Awaiting lock-in and shutting-down channels cannot receive either.
export function usableChannel(c) {
  if (!c || c.state !== 'CHANNELD_NORMAL') return false;
  if ('owner' in c && (c.owner == null || c.owner === '')) return false;
  return true;
}

const isBtcChannel = (c) => c.asset_label === 'BTC' || c.leg === 'btc';

// The largest room to receive, in atoms, in one open channel of this kind on this node.
export function largestRoom(channels, { kind, ticker, nodeKey }) {
  let best = 0;
  for (const c of channels || []) {
    if (!c || !c.node_key) continue;
    if (nodeKey && String(c.node_key).toLowerCase() !== String(nodeKey).toLowerCase()) continue;
    if (!usableChannel(c)) continue;
    const match = kind === 'BTC' ? isBtcChannel(c) : (!isBtcChannel(c) && (c.asset === kind || (ticker && c.asset_label === ticker)));
    if (!match) continue;
    const r = Number(c.receivable_units);
    if (Number.isFinite(r) && r > best) best = r;
  }
  return best;
}

const raw = (e) => String((e && e.message) ?? e ?? '').replace(/\s+/g, ' ').trim();

// The refusal in a person's words: what was wanted, and why not. The service's own text is Core
// Lightning's ("fundchannel: Could not afford 172968839sat using all 2 available UTXOs:
// 162992508sat short"), where "sat" means base units of the channel's asset.
export function refusalText(e, { ticker, atoms, fmt }) {
  const f = fmt || ((a) => String(a));
  const amt = (a) => f(a) + ' ' + ticker;
  const msg = raw(e);
  const short = /([0-9]+)\s*sat short/i.exec(msg);
  let why;
  if (short) why = `the Lightning service does not hold enough ${ticker} to open a channel to you right now (it is ${amt(short[1])} short)`;
  else if (msg) {
    // The reason is the end of what the service said.
    const tail = msg.length > 200 ? '… ' + msg.slice(msg.length - 200).replace(/^\S*\s/, '') : msg;
    why = `the Lightning service refused to open one: ${tail}`;
  } else why = 'the Lightning service could not open a channel to you right now';
  return `To receive ${amt(atoms)} over Lightning you need a channel with room for it, and ${why}. The receiving operation was stopped. Receive it on-chain instead, or try a smaller amount.`;
}

// Ask for room; on refusal, proceed only when an existing channel already has it.
//   request()   -> the service's answer, or throws its refusal
//   channels()  -> the wallet's channels as a fresh status gives them (may throw)
// Returns { requested: true } or { requested: false, existing: <room> }; throws the refusal otherwise.
// `checkFirst` (a warm node): look at the live channels first and skip the request only when one
// usable channel already has the whole amount; otherwise ask as usual. Never skips the check.
export async function ensureRoom({ request, channels, kind, ticker, nodeKey, atoms, fmt, checkFirst = false }) {
  if (checkFirst) {
    try {
      const have = largestRoom(await channels(), { kind, ticker, nodeKey });
      if (have >= Number(atoms)) return { requested: false, existing: have };
    } catch { /* unreadable: ask for room */ }
  }
  try {
    const r = await request();
    if (r?.ok === false) throw new Error(r.reason || r.error || 'Room request refused');
    return { requested: true, result: r ?? null };
  } catch (e) {
    let have = 0;
    try { have = largestRoom(await channels(), { kind, ticker, nodeKey }); } catch { have = 0; }
    if (have >= Number(atoms)) return { requested: false, existing: have };
    console.warn('[ln] inbound room refused:', raw(e));
    const err = new Error(refusalText(e, { ticker, atoms, fmt }));
    err.refusal = raw(e);
    err.inboundRefused = true;
    throw err;
  }
}
