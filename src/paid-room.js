// Serialize purchases in the wallet owner; persist paid receipts before claiming room.
export function paidRoomBuyer({ quote, claim, pay, load, save }) {
  let queue = Promise.resolve();
  return (p) => {
    const work = queue.then(async () => {
      let rec = await load(p.node_key);
      const q = await quote(p);
      if (!q?.ok) throw new Error(q?.reason || q?.error || (q?.already_have_room ? 'A channel already exists or is opening; wait for it to become usable.' : 'The service could not quote room to receive.'));
      if (rec && (rec.asset !== p.asset || Number(rec.amount) < p.amount)) throw new Error('An earlier room fee is already paid. Retry that purchase before buying more room.');
      const waiting = q.paid_waiting;
      if (!rec && waiting?.fee_txid && Number(waiting.amount) >= p.amount) rec = { ...p, ...waiting };
      const due = BigInt(q.due_now || 0);
      if (!rec && due > 0n) {
        if (!q.pay_to) throw new Error('The service gave no address for the room fee: ' + (q.prepaid_unavailable || 'try again later'));
        const sent = await pay({ chain: p.asset === 'BTC' ? 'btc' : 'seq', asset: p.asset, amount: String(due), address: q.pay_to });
        rec = { ...p, fee_txid: sent.txid };
        await save(p.node_key, rec);
      }
      try {
        const r = await claim({ ...p, months: rec?.months, mode: 'prepaid', fee_txid: rec?.fee_txid });
        if (r?.ok === false) throw new Error(r.reason || r.error || 'Room request refused');
        if (!r?.already_had_inbound) await save(p.node_key, null);
        return r;
      } catch (e) {
        if (rec?.fee_txid) throw new Error('Your room fee is already paid; retry to use the same payment. ' + e.message);
        throw e;
      }
    });
    queue = work.catch(() => {});
    return work;
  };
}
