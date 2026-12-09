// A transaction's outputs that pay someone, as the node lists them (getrawtransaction, verbose):
// every output but the fee and the carrier a drain of a confidential coin may hold (a bare
// OP_RETURN, script exactly 6a, its value confidential: src/drain-shape.js). At most one carrier,
// and never one whose value is in the clear.
import assert from 'node:assert/strict';

export function payingOutputs(vout, what = 'outputs') {
  const carriers = vout.filter((o) => o.scriptPubKey && o.scriptPubKey.hex === '6a' && o.value == null && o.valuecommitment);
  assert.ok(carriers.length <= 1, `${what}: at most one carrier`);
  return vout.filter((o) => o.scriptPubKey.type !== 'fee' && !carriers.includes(o));
}
