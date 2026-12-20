// Serialize purchases in the wallet owner; persist paid receipts before claiming room.
export function paidRoomBuyer({ quote, claim, pay, load, save, capture = () => undefined, guard = () => {} }) {
  let queue = Promise.resolve();
  return (input) => {
    const expectedGen = capture();
    const work = queue.then(async () => {
      const check = () => guard(expectedGen);
      check();
      let p = { ...input };
      let rec = await load(p.node_key);
      check();
      let q = await quote(p);
      check();
      if (!q?.ok && Number(q?.min) > p.amount) {
        p.amount = Math.max(p.amount, Number(q.min));
        q = await quote(p);
        check();
      }
      const waiting = q?.paid_waiting;
      if (rec && (q?.already_have_room || rec.asset !== p.asset || Number(rec.amount) < p.amount ||
          (q && Object.hasOwn(q, 'paid_waiting') && waiting?.fee_txid !== rec.fee_txid))) {
        await save(p.node_key, null);
        check();
        rec = null;
      }
      if (!q?.ok) throw new Error(q?.reason || q?.error || (q?.already_have_room ? 'A channel already exists or is opening; wait for it to become usable.' : 'The service could not quote room to receive.'));
      if (!rec && waiting?.fee_txid && (!waiting.asset || waiting.asset === p.asset) && Number(waiting.amount) >= p.amount) rec = { ...p, ...waiting };
      const due = BigInt(q.due_now || 0);
      if (!rec && due > 0n) {
        if (!q.pay_to) throw new Error('The service gave no address for the room fee: ' + (q.prepaid_unavailable || 'try again later'));
        check();
        const sent = await pay({ chain: p.asset === 'BTC' ? 'btc' : 'seq', asset: p.asset, amount: String(due), address: q.pay_to, expectedGen });
        check();
        rec = { ...p, fee_txid: sent.txid };
        await save(p.node_key, rec);
        check();
      }
      let r;
      check();
      try {
        r = await claim({ ...p, months: rec?.months, mode: 'prepaid', fee_txid: rec?.fee_txid });
        if (r?.ok === false) throw new Error(r.reason || r.error || 'Room request refused');
      } catch (e) {
        if (rec?.fee_txid) throw new Error('Your room fee is already paid; retry to use the same payment. ' + e.message);
        throw e;
      }
      check();
      if (!r?.already_had_inbound) { try { await save(p.node_key, null); } catch {} }
      return r;
    });
    queue = work.catch(() => {});
    return work;
  };
}

export function inboundServiceResult(r) {
  return r.requested ? r.result : { ok: true, already_had_inbound: true, receivable_units: r.existing };
}

export async function clearPaidRoomReceipts(storage) {
  const values = await storage.get(null);
  const keys = Object.keys(values).filter(k => k.startsWith('ext.paidRoom.'));
  if (keys.length) await storage.remove(keys);
}
