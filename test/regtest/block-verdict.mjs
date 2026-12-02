// A block's verdict on transactions, whatever the mempool says.
//
// The block the producer makes next is taken back (invalidateblock), the
// transactions are added to it, its witness commitment and merkle root are
// recomputed, and testproposedblock judges it: every check a block must pass
// except the leader's signature over its hash, the one thing adding a
// transaction breaks. The node then returns to its own block, so the chain
// advances by one. generateblock cannot serve on this chain: its own template
// fails the proof-of-stake coinbase checks before any transaction is read.
//
//   const verdict = await blockVerdict(call, produceHash, [hex, ...])
//   -> 'accepted', or the node's reason
//
// `call(method, params)` is an RPC to the node; `produceHash()` makes the next
// block and answers its hash. Start the node with -par=1, so a script failure
// is named rather than reported as block-validation-failed.
import { createHash } from 'node:crypto';

const sha256d = (b) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest();
const SHA_K = Uint32Array.from([0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb,
  0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f,
  0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
const SHA_IV = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
// SHA-256 of one 64-byte block from the initial state, without padding: the
// midstate Elements' fast merkle root combines its nodes with.
function midstate(left, right) {
  const blk = Buffer.concat([left, right]), w = new Uint32Array(64);
  for (let i = 0; i < 16; i++) w[i] = blk.readUInt32BE(i * 4);
  const r = (x, n) => (x >>> n) | (x << (32 - n));
  for (let i = 16; i < 64; i++) {
    const s0 = r(w[i - 15], 7) ^ r(w[i - 15], 18) ^ (w[i - 15] >>> 3), s1 = r(w[i - 2], 17) ^ r(w[i - 2], 19) ^ (w[i - 2] >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
  }
  let [a, b, c, d, e, f, g, h] = SHA_IV;
  for (let i = 0; i < 64; i++) {
    const t1 = (h + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + SHA_K[i] + w[i]) >>> 0;
    const t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
    h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
  }
  const out = Buffer.alloc(32);
  [a, b, c, d, e, f, g, h].forEach((v, i) => out.writeUInt32BE((SHA_IV[i] + v) >>> 0, i * 4));
  return out;
}
// Elements' ComputeFastMerkleRoot.
function fastRoot(leaves) {
  if (!leaves.length) return Buffer.alloc(32);
  const inner = [];
  let count = 0;
  for (const leaf of leaves) {
    let h = leaf; count++;
    let level = 0;
    while ((count & (1 << level)) === 0) { h = midstate(inner[level], h); level++; }
    inner[level] = h;
  }
  let level = 0;
  while ((count & (1 << level)) === 0) level++;
  let h = inner[level];
  while (count !== (1 << level)) {
    count += 1 << level; level++;
    while ((count & (1 << level)) === 0) { h = midstate(inner[level], h); level++; }
  }
  return h;
}
// One transaction at `at` in `b`: its end, the end of its non-witness part,
// where each output's script is, and the raw witness fields of each input and output.
function splitTx(b, at) {
  let i = at;
  const varint = () => { const f = b[i++]; if (f < 0xfd) return f; const n = f === 0xfd ? 2 : f === 0xfe ? 4 : 8; let v = 0; for (let k = n - 1; k >= 0; k--) v = v * 256 + b[i + k]; i += n; return v; };
  const bytes = () => { const s = i; const n = varint(); i += n; return b.subarray(s, i); };
  const conf = (kind) => { const p = b[i]; i += p === 0 ? 1 : p === 1 ? (kind === 'value' ? 9 : 33) : 33; };
  i += 4; const flags = b[i++];
  const nIn = varint(), coinbase = [];
  for (let k = 0; k < nIn; k++) {
    const nullPrev = b.subarray(i, i + 32).every((x) => x === 0) && b.readUInt32LE(i + 32) === 0xffffffff;
    coinbase.push(nullPrev);
    const n = b.readUInt32LE(i + 32); i += 36; bytes(); i += 4;
    if (!nullPrev && (n & 0x80000000)) { i += 64; conf('value'); conf('value'); }
  }
  const nOut = varint(), scripts = [];
  for (let k = 0; k < nOut; k++) { conf('asset'); conf('value'); conf('nonce'); const s = i; const n = varint(); scripts.push({ at: i, len: n, start: s }); i += n; }
  i += 4;
  const stripped = i, inWit = [], outWit = [];
  if (flags & 1) {
    for (let k = 0; k < nIn; k++) {
      const f = [bytes(), bytes()];
      const s1 = i; for (let w = varint(); w > 0; w--) bytes(); f.push(b.subarray(s1, i));
      const s2 = i; for (let w = varint(); w > 0; w--) bytes(); f.push(b.subarray(s2, i));
      inWit.push(f);
    }
    for (let k = 0; k < nOut; k++) outWit.push([bytes(), bytes()]);
  }
  return { at, end: i, stripped, scripts, inWit, outWit, coinbase, nIn, nOut, flags };
}
function txidOf(b, t) { const nw = Buffer.from(b.subarray(t.at, t.stripped)); nw[4] = 0; return sha256d(nw); }
function witnessLeaf(t) {
  const empty = Buffer.from([0]);
  const ins = [];
  for (let k = 0; k < t.nIn; k++) {
    const f = t.coinbase[k] || !t.inWit[k] ? [empty, empty, empty, empty] : t.inWit[k];
    ins.push(fastRoot(f.map((x) => sha256d(x))));
  }
  const outs = [];
  for (let k = 0; k < t.nOut; k++) outs.push(fastRoot((t.outWit[k] || [empty, empty]).map((x) => sha256d(x))));
  return fastRoot([fastRoot(ins), fastRoot(outs)]);
}

export async function blockVerdict(call, produceHash, hexes) {
  const hash = await produceHash();
  const blockHex = await call('getblock', [hash, 0]), headerHex = await call('getblockheader', [hash, false]);
  if (!blockHex.startsWith(headerHex)) throw new Error('the block does not start with its header');
  const rest = Buffer.from(blockHex.slice(headerHex.length), 'hex');
  let i = 0; const n0 = rest[i++];
  if (n0 >= 0xfd) throw new Error('too many transactions in the block');
  const raws = [];
  for (let k = 0; k < n0; k++) { const t = splitTx(rest, i); raws.push(Buffer.from(rest.subarray(i, t.end))); i = t.end; }
  for (const h of hexes) raws.push(Buffer.from(h, 'hex'));
  // The coinbase's witness commitment, recomputed over every transaction.
  const cb = raws[0], ct = splitTx(cb, 0);
  const leaves = raws.map((x) => witnessLeaf(splitTx(x, 0)));
  const nonce = (() => { const f = ct.inWit[0][2]; return f.subarray(2, 2 + f[1]); })();
  const commitment = sha256d(Buffer.concat([fastRoot(leaves), nonce]));
  const slot = [...ct.scripts].reverse().find((s) => s.len >= 38 && cb.subarray(s.at, s.at + 6).equals(Buffer.from('6a24aa21a9ed', 'hex')));
  if (!slot) throw new Error('the coinbase commits to no witnesses');
  commitment.copy(cb, slot.at + 6);
  // The merkle root over the transaction ids.
  let level = raws.map((x) => txidOf(x, splitTx(x, 0)));
  while (level.length > 1) {
    if (level.length % 2) level.push(level[level.length - 1]);
    const next = []; for (let k = 0; k < level.length; k += 2) next.push(sha256d(Buffer.concat([level[k], level[k + 1]])));
    level = next;
  }
  const header = Buffer.from(headerHex, 'hex'); level[0].copy(header, 36);
  const proposal = Buffer.concat([header, Buffer.from([raws.length]), ...raws]).toString('hex');
  await call('invalidateblock', [hash]);
  let verdict;
  try { await call('testproposedblock', [proposal]); verdict = 'accepted'; } catch (e) { verdict = String(e.message || e); }
  await call('reconsiderblock', [hash]);
  if (await call('getbestblockhash') !== hash) throw new Error('the node did not return to its block');
  return verdict;
}
