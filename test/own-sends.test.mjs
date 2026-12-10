// The wallet's own sends the network no longer has (src/own-sends.js), and how the engine and the
// popup use them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as ownTxs from '../vendor/own-txs.js';
import { createMissBook, dropBeatenFrom, hostDropBeaten, inputsOf, keepDropped, MISS_GAP_MS, DROPPED_WORDS } from '../src/own-sends.js';

const read = (f) => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const T = 'aa'.repeat(32);

test('two 404s at /tx/<txid> a minute apart make a send gone; one, or no answer, do not', () => {
  const m = createMissBook();
  assert.equal(m.due(T, 0), true);
  assert.equal(m.note(T, 404, 0), false, 'one miss: an explorer that has not caught up');
  assert.equal(m.due(T, MISS_GAP_MS - 1), false, 'read at most once a minute');
  assert.equal(m.note(T, 404, 30_000), false, 'a second miss within the minute is not enough');
  assert.equal(m.note(T, 404, MISS_GAP_MS), true, 'two misses a minute apart: gone, said once');
  assert.equal(m.left(T), true);
  assert.equal(m.note(T, 404, 2 * MISS_GAP_MS), false, 'not said twice');
  const n = createMissBook();
  n.note(T, 404, 0); n.note(T, 200, MISS_GAP_MS);
  assert.equal(n.note(T, 404, 2 * MISS_GAP_MS), false, 'an answer that has it starts the count again');
  const o = createMissBook();
  o.note(T, 404, 0); o.note(T, null, MISS_GAP_MS); o.note(T, 503, 2 * MISS_GAP_MS);
  assert.equal(o.left(T), false, 'no answer, or an error, is not a miss');
});

// The vendored list's interface the host needs: dropBeaten(wollet, ring, toTx) -> [{ txid, by }],
// removing from `ring`, in place, each entry one of whose inputs a transaction the wollet holds,
// other than it, spends. A stand-in of it, over a stand-in wollet.
function standIn() {
  return {
    dropBeaten(w, ring, toTx) {
      const spentBy = new Map();
      for (const t of w.transactions()) for (const i of t.inputs) spentBy.set(i, t.txid);
      const out = [];
      for (let k = ring.length - 1; k >= 0; k--) {
        const tx = toTx(ring[k].hex);
        const by = tx.inputs.map((i) => spentBy.get(i)).find((b) => b && b !== tx.txid);
        if (by) { out.push({ txid: tx.txid, by }); ring.splice(k, 1); }
      }
      return out;
    },
  };
}
test('a send a scan shows beaten leaves the list through the vendored dropBeaten once it offers one', () => {
  const toTx = (hex) => JSON.parse(hex);
  const mine = { txid: 'first', inputs: ['c:0'] };
  const ring = [{ hex: JSON.stringify(mine), at: 0 }, { hex: JSON.stringify({ txid: 'other', inputs: ['d:0'] }), at: 0 }];
  const w = { transactions: () => [{ txid: 'by', inputs: ['c:0'] }] };
  // The vendored list as it is: with dropBeaten, it takes the three arguments the host passes;
  // without, the host's own is used (above, and test/regtest/send-held.mjs beaten on a real wallet).
  if (typeof ownTxs.dropBeaten === 'function') assert.equal(ownTxs.dropBeaten.length, 3, 'dropBeaten(wollet, ring, toTx)');
  assert.equal(ring.length, 2);
  assert.deepEqual(dropBeatenFrom(standIn(), w, ring, toTx), [{ txid: 'first', by: 'by' }]);
  assert.deepEqual(ring.map((e) => toTx(e.hex).txid), ['other'], 'only the beaten one leaves');
  assert.deepEqual(dropBeatenFrom({ dropBeaten() { throw new Error('x'); } }, w, ring, toTx), [], 'a failure of it leaves the list as it was');
});

// An Elements transaction's hex with these inputs and no outputs (inputsOf reads the inputs alone).
const le32 = (n) => [0, 8, 16, 24].map((k) => ((n >>> k) & 0xff).toString(16).padStart(2, '0')).join('');
const inHex = (txid, vout, issuance = false) => txid.match(/../g).reverse().join('') + le32(issuance ? (vout | 0x80000000) >>> 0 : vout) + '00' + 'ffffffff'
  + (issuance ? '00'.repeat(64) + '01' + '00'.repeat(8) + '00' : '');
const txHex = (...ins) => '02000000' + '00' + ins.length.toString(16).padStart(2, '0') + ins.join('') + '00' + '00000000';
const A1 = '11'.repeat(31) + 'a1', B1 = '22'.repeat(31) + 'b1', C1 = '33'.repeat(31) + 'c1';

test('the inputs of a transaction are read from its bytes, an issuance and a coinbase included', () => {
  assert.deepEqual(inputsOf(txHex(inHex(A1, 0), inHex(B1, 7))), [`${A1}:0`, `${B1}:7`]);
  assert.deepEqual(inputsOf(txHex(inHex(A1, 2, true), inHex(C1, 1))), [`${A1}:2`, `${C1}:1`], 'an issuance input: its outpoint, and the next one read after its fields');
  assert.deepEqual(inputsOf(txHex('00'.repeat(32) + 'ffffffff' + '00' + 'ffffffff')), [], 'a coinbase input is no coin');
});

test('the host\'s dropBeaten: an own send a held transaction in a block, or not of the list, spends from under it leaves at once', () => {
  const ids = new Map();
  const mk = (id, ...ins) => { const hex = txHex(...ins); ids.set(hex, id); return hex; };
  const first = mk('first', inHex(A1, 0)), mine2 = mk('mine2', inHex(A1, 0), inHex(C1, 5)), other = mk('other', inHex(C1, 0));
  const by = mk('by', inHex(A1, 0), inHex(B1, 0));
  const toTx = (hex) => ({ txid: () => ({ toString: () => ids.get(hex) }) });
  const held = (id, hex, height) => ({ txid: () => ({ toString: () => id }), height: () => height, tx: () => ({ toString: () => hex }) });
  // Another device's replacement, in the mempool: not one of the list's own.
  let ring = [{ hex: first }, { hex: other }];
  assert.deepEqual(hostDropBeaten({ transactions: () => [held('first', first, undefined), held('by', by, undefined)] }, ring, toTx), [{ txid: 'first', by: 'by' }]);
  assert.deepEqual(ring.map((e) => ids.get(e.hex)), ['other']);
  // Two sends of the list's own that conflict, neither in a block: left to the misses.
  ring = [{ hex: first }, { hex: mine2 }];
  assert.deepEqual(hostDropBeaten({ transactions: () => [held('first', first, undefined), held('mine2', mine2, undefined)] }, ring, toTx), []);
  // One of them in a block: the other is beaten.
  assert.deepEqual(hostDropBeaten({ transactions: () => [held('first', first, undefined), held('mine2', mine2, 74)] }, ring, toTx), [{ txid: 'first', by: 'mine2' }]);
  assert.deepEqual(ring.map((e) => ids.get(e.hex)), ['mine2'], 'the one in a block stays');
  // Its own spend never beats it; a wallet that cannot be read drops nothing.
  ring = [{ hex: first }];
  assert.deepEqual(hostDropBeaten({ transactions: () => [held('first', first, 74)] }, ring, toTx), []);
  assert.deepEqual(hostDropBeaten({ transactions: () => { throw new Error('x'); } }, ring, toTx), []);
  assert.equal(ring.length, 1);
});

test('dropped sends are kept for History: newest first, at most 20, none over a week old', () => {
  let l = [];
  for (let i = 0; i < 25; i++) l = keepDropped(l, { txid: 't' + i, at: i }, 100);
  assert.equal(l.length, 20); assert.equal(l[0].txid, 't24');
  l = keepDropped(l, { txid: 't24', at: 101 }, 101);
  assert.equal(l.filter((r) => r.txid === 't24').length, 1, 'one record a send');
  assert.equal(keepDropped([{ txid: 'old', at: 0 }], { txid: 'new', at: 8 * 86400_000 }, 8 * 86400_000).length, 1);
});

test('the engine: a scan and its apply are one job; the list goes to both wallets; every own send is sent and held one way', () => {
  const eng = read('src/engine.js');
  const scan = eng.slice(eng.indexOf('function scanInto('), eng.indexOf('let _syncing'));
  assert.match(scan, /return withWollet\(async \(\) => \{\n\s*const u = await client\.fullScan\(w\);\n\s*if \(u\) w\.applyUpdate\(u\);\n\s*reapplyOwnTxsTo\(w\);/);
  const sync = eng.slice(eng.indexOf('export async function sync('), eng.indexOf('export async function syncFresh('));
  assert.match(sync, /await scanInto\(wollet\);/); assert.match(sync, /await scanInto\(creditWollet\(\)\);/);
  assert.doesNotMatch(sync, /client\.fullScan/, 'no scan outside scanInto');
  assert.doesNotMatch(eng + read('src/dex.js'), /client\.broadcast\(|applyTransaction\(finalized\)|noteOwn(?:Tx)?\(finalized\)/, 'every own send goes through broadcastOwn');
  const at = eng.indexOf('export async function broadcastRaw(');
  const raw = eng.slice(at, eng.indexOf('\n}\n', at));
  assert.equal((raw.match(/broadcastOwn\(/g) || []).length, 2, 'both of broadcastRaw\'s Sequentia paths hold what they send');
  assert.match(eng, /seqHistory\(60\)\.filter\(\(t\) => !t\.height && !t\.dropped/, 'a dropped send is never sped up');
});

test('History says a dropped send in words, and offers it no speed-up', () => {
  const popup = read('popup/popup.js');
  const at = popup.indexOf('if (t.dropped) {');
  assert.ok(at > 0);
  const block = popup.slice(at, popup.indexOf('continue;', at));
  assert.match(block, /DROPPED_WORDS\[t\.dropped\] \|\| DROPPED_WORDS\.gone/);
  assert.ok(at < popup.indexOf("'Speed up'"), 'before any Speed up button');
  assert.match(DROPPED_WORDS.gone, /^Dropped by the network: it will not confirm/);
});
