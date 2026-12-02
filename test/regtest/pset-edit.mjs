// A PSET v2 map editor for the drive: the site's and the attacker's tooling, never the
// wallet's. parse(b64) -> { global, inputs, outputs } (each a list of [key, value] Buffers),
// serialize(doc) -> b64.
const MAGIC = Buffer.from('70736574ff', 'hex');
function readVarint(b, o) {
  const x = b[o];
  if (x < 0xfd) return [x, o + 1];
  if (x === 0xfd) return [b.readUInt16LE(o + 1), o + 3];
  if (x === 0xfe) return [b.readUInt32LE(o + 1), o + 5];
  return [Number(b.readBigUInt64LE(o + 1)), o + 9];
}
function varint(n) {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b;
}
function readMap(b, o) {
  const m = [];
  for (;;) {
    let kl; [kl, o] = readVarint(b, o);
    if (kl === 0) return [m, o];
    const k = b.subarray(o, o + kl); o += kl;
    let vl; [vl, o] = readVarint(b, o);
    const v = b.subarray(o, o + vl); o += vl;
    m.push([Buffer.from(k), Buffer.from(v)]);
  }
}
export function parse(b64) {
  const b = Buffer.from(b64, 'base64');
  if (!b.subarray(0, 5).equals(MAGIC)) throw new Error('not a PSET');
  let o = 5, global;
  [global, o] = readMap(b, o);
  const get = (k) => global.find(([kk]) => kk.length === 1 && kk[0] === k);
  const nIn = readVarint(get(0x04)[1], 0)[0], nOut = readVarint(get(0x05)[1], 0)[0];
  const inputs = [], outputs = [];
  for (let i = 0; i < nIn; i++) { let m; [m, o] = readMap(b, o); inputs.push(m); }
  for (let i = 0; i < nOut; i++) { let m; [m, o] = readMap(b, o); outputs.push(m); }
  return { global, inputs, outputs };
}
export function serialize(doc) {
  const parts = [MAGIC];
  const put = (m) => { for (const [k, v] of m) parts.push(varint(k.length), k, varint(v.length), v); parts.push(Buffer.from([0])); };
  put(doc.global); doc.inputs.forEach(put); doc.outputs.forEach(put);
  return Buffer.concat(parts).toString('base64');
}
export const PROP_ASSET = Buffer.from('fc047073657402', 'hex');
export function set(m, key, val) {
  const i = m.findIndex(([k]) => k.equals(key));
  if (i >= 0) m[i] = [key, val]; else m.push([key, val]);
}
export function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; }
export const assetBytes = (hex) => Buffer.from(hex, 'hex').reverse();
