// Whether the wallet has a name for an asset is its own record's answer (src/assets.js assetMeta):
// an asset with no record is shown by the start of its id and marked `unnamed`; an asset the person
// or the registry named keeps that name, whatever it looks like. The site approval passes "no name"
// for an unnamed asset to the shared words (src/provider-router.js), which then count it in its
// smallest units and say so (test/psetscope.test.mjs).
//   node --test test/asset-no-name.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const store = {};
globalThis.chrome = { storage: { local: {
  get: async (k) => ({ [k]: store[k] }),
  set: async (o) => { Object.assign(store, o); },
} } };
const A = await import('../src/assets.js');

test('an asset with no record is marked as having no name', () => {
  const m = A.assetMeta('841a695e'.padEnd(64, '0'));
  assert.equal(m.unnamed, true);
  assert.equal(m.ticker, '841a695e…');
});

test('a name the person gave is a name, even one that looks like the start of the id', async () => {
  const q = 'abcdef12'.padEnd(64, '0');
  await A.saveLabel(q, { ticker: 'abcdef12…', name: 'Mine', precision: 8 });
  const m = A.assetMeta(q);
  assert.ok(!m.unnamed);
  assert.equal(m.ticker, 'abcdef12…');
  assert.equal(m.precision, 8);
});
