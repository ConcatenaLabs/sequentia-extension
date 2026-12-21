import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registryAssets, restoreCaches } from '../src/assets.js';
import { pickerMatches } from '../vendor/asset-picker.js';

const popup = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
const extract = (name) => popup.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))[0];
const held = 'aa'.repeat(32), admitted = 'bb'.repeat(32), registered = 'cc'.repeat(32);
const make = (OV, pairs = { chains: {} }, assetInfo = {}) =>
  new Function('OV', 'pairs', 'assetInfo', `${extract('knownAssets')}\n${extract('metaOf')}\nreturn { knownAssets, metaOf };`)(OV, pairs, assetInfo);

test('registry snapshot reaches You receive searches by ticker, name and asset id', async () => {
  const cache = { [registered]: { ticker: 'ONLY', name: 'Registry exclusive', precision: 3 } };
  globalThis.chrome = { storage: { local: { get: async (key) => ({ [key]: key === 'ext.registryCache' ? cache : null }) } } };
  try { await restoreCaches(); } finally { delete globalThis.chrome; }
  const snapshot = registryAssets();
  const api = make({ rows: [], registryAssets: snapshot });
  assert.deepEqual(api.knownAssets(), ['BTC', registered]);
  const items = api.knownAssets().map((hex) => ({ hex, ...api.metaOf(hex) }));
  for (const query of ['only', 'registry exclusive', registered, registered.slice(0, 20)]) {
    assert.deepEqual(pickerMatches(items, query).map((r) => r.hex), [registered]);
  }
  assert.deepEqual(pickerMatches(items, '').map((r) => r.hex), ['BTC']);
  snapshot[registered].ticker = 'changed';
  assert.equal(registryAssets()[registered].ticker, 'ONLY');
  const background = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  assert.match(background, /registryAssets: A\.registryAssets\(\)/);
  assert.match(popup, /knownAssets, vestingAtoms: vestingAtomsOf, \.\.\.chainHooks\.composer,/);
  // `held` reaches the composer through its chain hooks.
  assert.match(popup, /makeComposerHooks\(\{[^}]*\bheld,/);
});

test('BTC, holdings and admitted assets retain order and metadata without duplicates', () => {
  const api = make({ rows: [{ key: held, ticker: 'HELD', precision: 2 }, { key: 'BTC' }],
    registryAssets: { [registered]: {}, [admitted]: { ticker: 'registry' }, [held]: { ticker: 'registry' }, BTC: {} } },
  { chains: { seq: { pairs: [{ pay: admitted, receive: held }, { pay: 'BTC', receive: admitted }] } } },
  { [admitted]: { ticker: 'ADMITTED' } });
  assert.deepEqual(api.knownAssets(), ['BTC', held, admitted, registered]);
  assert.equal(api.metaOf('BTC').ticker, 'BTC');
  assert.equal(api.metaOf(held).ticker, 'HELD');
  assert.equal(api.metaOf(admitted).ticker, 'ADMITTED');
  assert.deepEqual(make(null).knownAssets(), ['BTC']);
  assert.deepEqual(make({ rows: [] }).knownAssets(), ['BTC']);
});
