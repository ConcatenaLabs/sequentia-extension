// What a drain of tSEQ pays the address it was made to, read from its outputs: the payment, the
// fee (the output with an empty script) and, when the drain spends a confidential coin whose
// blinding does not cancel and every other output is in the clear, ONE carrier the kit adds: a
// bare OP_RETURN (script exactly 6a) whose value is confidential and commits to zero. Nothing is
// burned, so the payment and the fee are all that was spent. The carrier is never a payment, a burn
// or a recipient, and is never shown: Max's figure and the review are the payment alone. Any other
// output, or more than one carrier, is refused. Plain module (no wasm): engine.js maps a PSET's
// outputs to { script, value, asset } (value and asset null when confidential), as the shared
// module's parseTx reads a transaction's.
export const CARRIER_SCRIPT = '6a';

export function isCarrier(o) {
  return !!o && o.script === CARRIER_SCRIPT && o.value == null;
}

export function drainPays(outputs, spk, policyHex) {
  let paid = 0n, carriers = 0;
  for (const o of outputs) {
    if (o.script === '') continue;                         // the fee
    if (isCarrier(o)) { carriers++; continue; }
    if (o.script === spk && o.asset === policyHex && o.value != null) { paid += BigInt(o.value); continue; }
    throw new Error('this transaction pays something other than the address it was made to');
  }
  if (carriers > 1) throw new Error('this transaction pays something other than the address it was made to');
  if (paid <= 0n) throw new Error('nothing left to send after the fee');
  return paid;
}
