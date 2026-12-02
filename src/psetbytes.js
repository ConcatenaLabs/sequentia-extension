// Taking this wallet's key origins back out of a PSET, as bytes.
//
// The kit's signer needs the wallet's key origins on the inputs it signs, and
// adds them itself; a PSET that goes back to a site carries none, since they say
// which keys the wallet derives and are nobody else's business. A site's PSET is
// read and signed by the kit (`Wollet.signingScope`, `Signer.signScoped`, which
// take every origin off themselves); this file serves the wallet's own PSETs
// (the DEX's fills), whose origins come off with `stripBip32`.
//
// It walks the PSET v2 key/value maps and nothing else.

const MAGIC = [0x70, 0x73, 0x65, 0x74, 0xff];

function b64ToBytes(b64) {
  const bin = atob(b64.trim()); const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return a;
}
function bytesToB64(a) {
  let s = ''; for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s);
}
// A cursor over the maps: [global, input..., output...].
function reader(b) {
  let i = 0;
  const varint = () => {
    const x = b[i++];
    if (x < 0xfd) return x;
    if (x === 0xfd) { const v = b[i] | (b[i + 1] << 8); i += 2; return v; }
    if (x === 0xfe) { const v = (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; i += 4; return v; }
    let v = 0; for (let k = 0; k < 8; k++) v += b[i + k] * Math.pow(2, 8 * k); i += 8; return v;
  };
  return {
    get pos() { return i; },
    set pos(v) { i = v; },
    varint,
    map() {
      const entries = [];
      for (;;) {
        const klen = varint();
        if (klen === 0) return entries;
        const key = b.slice(i, i + klen); i += klen;
        const vlen = varint();
        const val = b.slice(i, i + vlen); i += vlen;
        entries.push([key, val]);
      }
    },
  };
}

function leNumber(bytes) {
  let v = 0;
  for (let k = 0; k < bytes.length; k++) v += bytes[k] * Math.pow(2, 8 * k);
  return v;
}
/**
 * The same PSET without this wallet's key origins. They say which keys the
 * wallet derives and are nobody else's business; a signature does not need
 * them, and finalising does not either.
 */
export function stripBip32(b64) {
  return dropKeys(b64, new Set([0x01]), new Set([0x06]), new Set([0x02]));
}

function dropKeys(b64, globalTypes, inputTypes, outputTypes) {
  const b = b64ToBytes(b64);
  for (let k = 0; k < 5; k++) if (b[k] !== MAGIC[k]) throw new Error('not a PSET');
  const out = [...MAGIC];
  const r = reader(b);
  r.pos = 5;
  const emitVarint = (v) => {
    if (v < 0xfd) out.push(v);
    else if (v <= 0xffff) { out.push(0xfd, v & 0xff, (v >> 8) & 0xff); }
    else if (v <= 0xffffffff) { out.push(0xfe, v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff); }
    else { out.push(0xff); for (let k = 0; k < 8; k++) out.push(Math.floor(v / Math.pow(2, 8 * k)) & 0xff); }
  };
  const copy = (entries, dropTypes) => {
    for (const [key, val] of entries) {
      if (dropTypes.has(key[0])) continue;
      emitVarint(key.length); for (const x of key) out.push(x);
      emitVarint(val.length); for (const x of val) out.push(x);
    }
    out.push(0x00);
  };
  const global = r.map();
  let inCount = 0, outCount = 0;
  for (const [key, val] of global) {
    if (key.length === 1 && key[0] === 0x04) inCount = leNumber(val);
    if (key.length === 1 && key[0] === 0x05) outCount = leNumber(val);
  }
  copy(global, globalTypes);
  for (let n = 0; n < inCount; n++) copy(r.map(), inputTypes);
  for (let n = 0; n < outCount; n++) copy(r.map(), outputTypes);
  return bytesToB64(Uint8Array.from(out));
}
